import CryptoKit
import Foundation
import Security
import StoreKit
import UIKit
import WebKit

/*
 * In-app purchases (StoreKit 2): beans, and since bridge version 2 (2026-12-14) thank-you payments ("谢媒"). The contract between the server, the web page and this file
 * is ios/对接约定-内购与推送.md, part 1. Change that document together with the Windows side before changing behaviour here.
 *
 * Who does what (contract section 2): the web top-up page only asks which products exist, shows them, tells native which one to buy
 * and waits for the result. Buying, handing the signed transaction (JWS) to the server and telling Apple "delivered"
 * (transaction.finish()) all happen here, so a purchase made right before the page closed or the network dropped
 * goes through the same delivery path later (section 6).
 *
 * Thank-you payments (contract section 11): five more consumables, com.wh.hongniang.thanks.<yuan>, listed by the server in
 * config.thanksProducts while that feature is on. They are bought, delivered and finished exactly like beans; the server books an
 * order instead of beans (the answer has beans "0" and no balance).
 */

extension Notification.Name {
    /// A purchase was credited by the server: native places that show the bean balance (the "Me" tab row) should fetch it again.
    static let hnBeansCredited = Notification.Name("hnBeansCredited")
}

/// Constants shared with the web container (HnViews.swift). Kept outside the main-actor class so they can be read from anywhere.
enum IapBridge {
    /// Version of the web <-> native contract. Injected as `window.__hnIap`; old App versions do not have it.
    /// 2 = thank-you products are delivered too, and the `credited` event carries `productId`.
    static let version = 2
    /// Goes into the same WKUserScript as `window.__hnBridge`. A container that injects this MUST route `type == "iap"` messages to IapCenter.
    static let userScript = "window.__hnIap=\(version);"
    /// Our six bean consumables are `com.wh.hongniang.beans.<yuan>`.
    static let productPrefix = "com.wh.hongniang.beans."
    /// The five thank-you consumables are `com.wh.hongniang.thanks.<yuan>`.
    static let thanksPrefix = "com.wh.hongniang.thanks."
    /// Transactions of anything else are not ours to deliver.
    static func isOurs(_ productId: String) -> Bool { productId.hasPrefix(productPrefix) || productId.hasPrefix(thanksPrefix) }
    static func isThanks(_ productId: String) -> Bool { productId.hasPrefix(thanksPrefix) }

    #if DEBUG
    /// Debug builds only: log page visibility events, to answer contract section 10
    /// ("does the page get visibilitychange / pageshow when the payment sheet shows up"). Output goes through GameLog.consoleForwardScript.
    static let debugVisibilityScript = WKUserScript(source: """
    (function(){
      document.addEventListener('visibilitychange', function(){ console.log('[iap-debug] visibilitychange -> ' + document.visibilityState); });
      window.addEventListener('pageshow', function(e){ console.log('[iap-debug] pageshow persisted=' + e.persisted); });
      window.addEventListener('pagehide', function(e){ console.log('[iap-debug] pagehide persisted=' + e.persisted); });
      window.addEventListener('blur', function(){ console.log('[iap-debug] window blur'); });
      window.addEventListener('focus', function(){ console.log('[iap-debug] window focus'); });
    })();
    """, injectionTime: .atDocumentStart, forMainFrameOnly: true)
    #endif
}

@MainActor
final class IapCenter {
    static let shared = IapCenter()

    // MARK: - Wire types

    /// GET /api/pay/iap/config
    private struct Config: Decodable {
        struct Item: Decodable { var id: String? }
        var on: Bool?
        var accountToken: String?
        var products: [Item]?
        /// Thank-you products; empty or missing unless that feature is switched on
        var thanksProducts: [Item]?
        var sandbox: Bool?
    }

    /// `data` of POST /api/pay/iap/finish
    private struct FinishResp: Decodable {
        var state: String?
        /// The only thing that decides whether transaction.finish() is called. Missing or not a boolean = decoding fails = "not delivered".
        var finish: Bool
        var reason: String?
        var message: String?
        var beans: String?
        var balance: String?
        var environment: String?
    }

    private struct FinishEnvelope: Decodable {
        var code: Int
        var msg: String?
        var data: FinishResp?
    }

    /// What happened when a transaction was handed to the server
    private enum Delivery {
        /// The server answered (HTTP 200, code 0). `finish` has already been honoured.
        case answered(FinishResp)
        /// Offline, timeout, HTTP != 200, code != 0, 401, 429, unreadable body… Nothing was finished; try again later.
        case notDelivered(String)
    }

    /// Result of one `buy` message, sent back to the page as the single `buy` event
    private struct BuyOutcome {
        var state: String
        var message: String? = nil
        var beans: String? = nil
        var balance: String? = nil

        static func failed(_ message: String) -> BuyOutcome { BuyOutcome(state: "failed", message: message) }
    }

    // MARK: - State

    /// Web containers that injected `window.__hnIap` (HnWebView). Weak: a closed page just disappears from here.
    private let pages = NSHashTable<WKWebView>.weakObjects()
    /// The purchase in progress, if any. A `buy` arriving while this is set is answered with `busy`.
    private var buyTask: Task<Void, Never>?
    /// Transactions Apple was told are delivered during this run of the App
    private var settled = Set<UInt64>()
    /// Last time each transaction was handed to the server and whether the server answered. Used to keep at least
    /// `minRetryGap` between two attempts for the same transaction (contract section 5.5).
    private var lastAttempt: [UInt64: (at: Date, answered: Bool)] = [:]
    /// One request per transaction at a time: a second caller waits for the first one's result
    private var inFlight: [UInt64: Task<Delivery, Never>] = [:]
    /// The long-running task: Transaction.unfinished once, then Transaction.updates forever
    private var listenTask: Task<Void, Never>?
    private var retryTask: Task<Void, Never>?
    private var retryDelay: TimeInterval = 0
    private var sweeping = false
    private var lastSweep = Date.distantPast
    private var foregroundObserver: NSObjectProtocol?

    private static let minRetryGap: TimeInterval = 30
    private static let maxRetryDelay: TimeInterval = 600
    /// Coming back from the background re-checks unfinished transactions at most this often
    private static let foregroundSweepGap: TimeInterval = 60
    /// What the page is told when the money left but the server has not booked the purchase yet
    private static func paidButNotDelivered(_ productId: String) -> String {
        IapBridge.isThanks(productId) ? "已经付款，这笔谢媒稍后会自动记上" : "已经付款，牵豆稍后自动到账"
    }

    private func log(_ msg: String) { NSLog("[Iap] %@", msg) }

    // MARK: - Lifecycle (contract section 6)

    /// Call when the login identity is ready (main stage entered). Hands over whatever was left undelivered, then keeps listening.
    func start() {
        guard listenTask == nil else { return }
        log("start")
        #if DEBUG
        debugProbeProducts()
        #endif
        listenTask = Task { [weak self] in
            await self?.sweep(why: "launch")
            for await result in StoreKit.Transaction.updates {
                if Task.isCancelled { break }
                await self?.backfill(result, from: "updates")
            }
        }
        if foregroundObserver == nil {
            foregroundObserver = NotificationCenter.default.addObserver(forName: UIApplication.willEnterForegroundNotification, object: nil, queue: .main) { _ in
                Task { @MainActor in IapCenter.shared.onForeground() }
            }
        }
    }

    /// Call when the login identity changes or goes away. Nothing is handed over until `start()` is called again under the new identity.
    func stop() {
        guard listenTask != nil || retryTask != nil else { return }
        log("stop")
        listenTask?.cancel()
        listenTask = nil
        retryTask?.cancel()
        retryTask = nil
        retryDelay = 0
        lastAttempt.removeAll()
    }

    /// The process can stay alive for days: a purchase the server refused earlier (switch off, sandbox list) is tried again when the user comes back.
    private func onForeground() {
        guard listenTask != nil, Date().timeIntervalSince(lastSweep) >= Self.foregroundSweepGap else { return }
        Task { await sweep(why: "foreground") }
    }

    private func sweep(why: String) async {
        guard !sweeping else { return }
        sweeping = true
        defer { sweeping = false }
        lastSweep = Date()
        var n = 0
        for await result in StoreKit.Transaction.unfinished {
            if Task.isCancelled { return }
            n += 1
            await backfill(result, from: "unfinished/\(why)")
        }
        log("sweep(\(why)) done, unfinished=\(n)")
    }

    /// A transaction that did not come out of the purchase on screen right now: left over from an earlier run, approved later, bought elsewhere.
    private func backfill(_ result: VerificationResult<StoreKit.Transaction>, from: String) async {
        let txn = result.unsafePayloadValue
        guard IapBridge.isOurs(txn.productID) else {
            log("backfill(\(from)): txn \(txn.id) product \(txn.productID) is not ours, left alone")
            return
        }
        // The purchase on screen reports its own transaction (as the `buy` event). Wait for it so the same transaction is not announced twice.
        while let t = buyTask { await t.value }
        guard listenTask != nil, !Task.isCancelled else { return }
        guard Api.token?.isEmpty == false else { return }
        if settled.contains(txn.id) { return }
        if let last = lastAttempt[txn.id], Date().timeIntervalSince(last.at) < Self.minRetryGap {
            // Tried a moment ago. If the server never answered, come back later; if it answered "no", the next launch / foreground asks again.
            if !last.answered { scheduleRetry() }
            return
        }
        log("backfill(\(from)): txn \(txn.id) product \(txn.productID)")
        switch await deliver(txn, jws: result.jwsRepresentation) {
        case .answered(let r):
            if r.state == "credited" { announceCredited(productId: txn.productID, beans: r.beans, balance: r.balance, alsoTell: nil) }
        case .notDelivered:
            scheduleRetry()
        }
    }

    /// After a failed hand-over: look at the unfinished transactions again in 30 s, then 60 s, 120 s… up to 10 min.
    private func scheduleRetry() {
        guard retryTask == nil, listenTask != nil else { return }
        retryDelay = retryDelay == 0 ? Self.minRetryGap : min(retryDelay * 2, Self.maxRetryDelay)
        let delay = retryDelay
        log("retry in \(Int(delay))s")
        retryTask = Task { [weak self] in
            // One extra second so the per-transaction gap check in backfill() has certainly passed
            try? await Task.sleep(nanoseconds: UInt64((delay + 1) * 1_000_000_000))
            guard let self, !Task.isCancelled else { return }
            self.retryTask = nil
            await self.sweep(why: "retry")
        }
    }

    // MARK: - Delivery (contract section 5, steps 4 and 5)

    /// Hand one transaction to the server; call `finish()` only when the server says `finish == true`.
    private func deliver(_ txn: StoreKit.Transaction, jws: String) async -> Delivery {
        if let running = inFlight[txn.id] { return await running.value }
        #if DEBUG
        debugDump(jws: jws, txn: txn)
        #endif
        let task = Task { @MainActor [weak self] () -> Delivery in
            guard let self else { return .notDelivered("gone") }
            do {
                let r = try await self.postFinish(jws)
                self.lastAttempt[txn.id] = (Date(), true)
                self.log("finish api: txn \(txn.id) state=\(r.state ?? "") finish=\(r.finish) reason=\(r.reason ?? "") env=\(r.environment ?? "")")
                if r.finish {
                    await txn.finish()
                    self.settled.insert(txn.id)
                    self.retryDelay = 0
                }
                return .answered(r)
            } catch {
                self.lastAttempt[txn.id] = (Date(), false)
                let why = (error as? ApiError)?.msg ?? error.localizedDescription
                self.log("finish api: txn \(txn.id) not delivered: \(why)")
                return .notDelivered(why)
            }
        }
        inFlight[txn.id] = task
        let d = await task.value
        inFlight[txn.id] = nil
        return d
    }

    /// POST /api/pay/iap/finish { jws }. Throws for everything that is not "HTTP 200 + code 0 + readable data".
    private func postFinish(_ jws: String) async throws -> FinishResp {
        guard let token = Api.token, !token.isEmpty else { throw ApiError(code: 401, msg: "not logged in") }
        var req = URLRequest(url: URL(string: Api.baseURL + "/api/pay/iap/finish")!)
        req.httpMethod = "POST"
        req.timeoutInterval = 30
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        req.setValue(I18nStore.shared.lang, forHTTPHeaderField: "Accept-Language")
        req.httpBody = try JSONSerialization.data(withJSONObject: ["jws": jws])
        let (data, resp) = try await URLSession.shared.data(for: req)
        let status = (resp as? HTTPURLResponse)?.statusCode ?? 0
        guard status == 200 else { throw ApiError(code: status, msg: "HTTP \(status)") }
        let env = try JSONDecoder().decode(FinishEnvelope.self, from: data)
        guard env.code == 0, let r = env.data else { throw ApiError(code: env.code, msg: env.msg ?? "code \(env.code)") }
        return r
    }

    // MARK: - Messages from the web page (contract section 4)

    /// Called by a container that injected `window.__hnIap` right after it created its web view
    func register(_ web: WKWebView) {
        pages.add(web)
    }

    /// `{ type: 'iap', action: 'products' | 'buy', … }` posted by the page in `web`
    func handle(_ body: [String: Any], from web: WKWebView) {
        switch body["action"] as? String {
        case "products":
            let ids = Array(Set(((body["ids"] as? [Any]) ?? []).compactMap { $0 as? String }.filter { !$0.isEmpty && $0.count <= 100 }).prefix(20))
            Task { [weak web] in
                let list = await self.products(ids)
                if let web { self.emit(["kind": "products", "products": list], to: web) }
            }
        case "buy":
            let productId = body["productId"] as? String ?? ""
            // Every buy gets exactly one buy event. While one purchase is running, later ones are not started.
            guard buyTask == nil else {
                log("buy \(productId): busy")
                emit(["kind": "buy", "productId": productId, "state": "busy"], to: web)
                return
            }
            buyTask = Task { [weak web] in
                let o = await self.purchase(productId)
                self.log("buy \(productId): \(o.state)\(o.message.map { " (\($0))" } ?? "")")
                var event: [String: Any] = ["kind": "buy", "productId": productId, "state": o.state]
                if let m = o.message, !m.isEmpty { event["message"] = m }
                if let b = o.beans { event["beans"] = b }
                if let b = o.balance { event["balance"] = b }
                if o.state == "credited" {
                    // The page that asked gets the buy event; if it is gone, other open pages hear `credited` instead
                    self.announceCredited(productId: productId, beans: o.beans, balance: o.balance, alsoTell: web == nil ? nil : [])
                }
                if let web { self.emit(event, to: web) }
                self.buyTask = nil
            }
        default:
            break
        }
    }

    /// What Apple has for these product ids, as `[{ id, displayPrice }]`. Empty when purchases are not allowed or nothing was found.
    private func products(_ ids: [String]) async -> [[String: String]] {
        guard !ids.isEmpty, AppStore.canMakePayments else {
            log("products: none (ids=\(ids.count) canMakePayments=\(AppStore.canMakePayments))")
            return []
        }
        do {
            let found = try await Product.products(for: ids)
            // The server only credits consumables; anything set up as another type in App Store Connect is not offered
            let usable = found.filter { $0.type == .consumable }
            log("products: asked \(ids.count), Apple has \(found.count), consumable \(usable.count): " + usable.map { "\($0.id)=\($0.displayPrice)" }.sorted().joined(separator: ", "))
            return usable.map { ["id": $0.id, "displayPrice": $0.displayPrice] }
        } catch {
            log("products: failed: \(error.localizedDescription)")
            return []
        }
    }

    // MARK: - One purchase (contract section 5)

    private func purchase(_ productId: String) async -> BuyOutcome {
        guard !productId.isEmpty, productId.count <= 100 else { return .failed("没有买成：商品不对") }
        guard Api.token?.isEmpty == false else { return .failed("还没有登录，不能购买") }

        // 1. Ask the server every time: is IAP on, and what is this account's token right now.
        //    The token changes when the login identity changes, so it is never taken from the page and never stored.
        let config: Config
        do {
            config = try await Api.request("/pay/iap/config")
        } catch {
            return .failed("没有买成：\((error as? ApiError)?.msg ?? error.localizedDescription)")
        }
        guard config.on == true else { return BuyOutcome(state: "off") }
        guard ((config.products ?? []) + (config.thanksProducts ?? [])).contains(where: { $0.id == productId }) else {
            // Not on the server's lists (beans, or thank-you while that feature is on) = the server would never book it. Do not let the user pay for it.
            return .failed("这一档现在不能买")
        }
        guard let accountToken = UUID(uuidString: config.accountToken ?? "") else {
            // Without a valid appAccountToken the server credits nothing. Do not buy.
            return .failed("没有买成：服务器给的账号编号不对")
        }
        guard AppStore.canMakePayments else { return .failed("这台设备现在不能在 App Store 购买") }

        let product: Product
        do {
            guard let p = try await Product.products(for: [productId]).first, p.type == .consumable else {
                return .failed("App Store 里没有这一档")
            }
            product = p
        } catch {
            return .failed("没有买成：\(error.localizedDescription)")
        }

        // 2. Buy, always with appAccountToken: the server uses it to tell whose purchase this is.
        let result: Product.PurchaseResult
        do {
            result = try await product.purchase(options: [.appAccountToken(accountToken)])
        } catch {
            return .failed("没有买成：\(error.localizedDescription)")
        }

        // 3. + 4. Whatever StoreKit thinks of the signature, the server decides.
        switch result {
        case .success(let verification):
            let txn = verification.unsafePayloadValue
            if case .unverified(_, let e) = verification { log("buy: txn \(txn.id) unverified on device: \(e.localizedDescription)") }
            switch await deliver(txn, jws: verification.jwsRepresentation) {
            case .answered(let r):
                switch r.state {
                case "credited": return BuyOutcome(state: "credited", message: r.message, beans: r.beans, balance: r.balance)
                case "dup": return BuyOutcome(state: "dup", message: r.message, beans: r.beans, balance: r.balance)
                case "rejected": return BuyOutcome(state: "rejected", message: r.message)
                case "off": return BuyOutcome(state: "off", message: r.message)
                default: return .failed(r.message ?? Self.paidButNotDelivered(productId))
                }
            case .notDelivered:
                // 5. Paid but not handed over: never finish(), leave it to the backfill, no immediate retry.
                scheduleRetry()
                return .failed(Self.paidButNotDelivered(productId))
            }
        case .userCancelled:
            return BuyOutcome(state: "cancelled")
        case .pending:
            return BuyOutcome(state: "pending")
        @unknown default:
            return .failed("没有买成")
        }
    }

    // MARK: - Events to the web page

    /// Runs `window.__hnIapEvent && window.__hnIapEvent(<JSON>)` in the page. Only our own pages are spoken to.
    private func emit(_ event: [String: Any], to web: WKWebView) {
        guard Api.isOwnWebUrl(web.url),
              let data = try? JSONSerialization.data(withJSONObject: event),
              var json = String(data: data, encoding: .utf8) else { return }
        // JSON may contain these two raw; older JavaScript parsers treat them as line breaks
        json = json.replacingOccurrences(of: "\u{2028}", with: "\\u2028").replacingOccurrences(of: "\u{2029}", with: "\\u2029")
        web.evaluateJavaScript("window.__hnIapEvent && window.__hnIapEvent(\(json));void 0", completionHandler: nil)
    }

    /// A purchase was booked by the server. For beans the native balance displays refresh (a thank-you changes no balance);
    /// open pages get `{ kind: 'credited', productId }` unless `alsoTell` is empty (the page that asked is told through its own buy event).
    private func announceCredited(productId: String, beans: String?, balance: String?, alsoTell: [WKWebView]?) {
        if !IapBridge.isThanks(productId) { NotificationCenter.default.post(name: .hnBeansCredited, object: nil) }
        var event: [String: Any] = ["kind": "credited", "productId": productId]
        if let beans { event["beans"] = beans }
        if let balance { event["balance"] = balance }
        for web in alsoTell ?? pages.allObjects { emit(event, to: web) }
    }

    // MARK: - Debug

    #if DEBUG
    /// Debug builds only: at start, log what App Store Connect has for the six bean tiers (contract section 1) and the five
    /// thank-you tiers (section 11), whatever the server switches say.
    /// Tells apart "products not set up / agreement not signed" from "server switch off" while testing.
    private func debugProbeProducts() {
        let ids = [1, 5, 10, 30, 50, 100].map { IapBridge.productPrefix + "\($0)" }
            // 8 = the owner's temporary test tier (2026-12-14); take it out here when it is removed on the server
            + [8, 520, 1048, 1599, 1999, 7499].map { IapBridge.thanksPrefix + "\($0)" }
        Task {
            do {
                let found = try await Product.products(for: ids)
                let missing = Set(ids).subtracting(found.map(\.id)).sorted()
                self.log("probe: canMakePayments=\(AppStore.canMakePayments) Apple has \(found.count)/\(ids.count): "
                    + found.sorted { $0.price < $1.price }.map { "\($0.id) \($0.type.rawValue) \($0.displayPrice)" }.joined(separator: " | ")
                    + (missing.isEmpty ? "" : " missing=\(missing)"))
            } catch {
                self.log("probe: Product.products failed: \(error)")
            }
        }
    }

    /// Debug builds only: print what a real Apple transaction JWS looks like (header alg, certificate chain, payload field names),
    /// to check the server's assumptions listed in contract section 10. Never part of a release build.
    private func debugDump(jws: String, txn: StoreKit.Transaction) {
        func decode(_ part: Substring) -> Data? {
            var s = part.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
            while s.count % 4 != 0 { s += "=" }
            return Data(base64Encoded: s)
        }
        let parts = jws.split(separator: ".", omittingEmptySubsequences: false)
        log("jws: txn \(txn.id) parts=\(parts.count) length=\(jws.count) signatureBytes=\(parts.count == 3 ? (decode(parts[2])?.count ?? -1) : -1)")
        guard parts.count == 3,
              let h = decode(parts[0]).flatMap({ try? JSONSerialization.jsonObject(with: $0) }) as? [String: Any],
              let p = decode(parts[1]).flatMap({ try? JSONSerialization.jsonObject(with: $0) }) as? [String: Any] else {
            log("jws: cannot decode header / payload")
            return
        }
        let x5c = h["x5c"] as? [String] ?? []
        log("jws header: keys=\(h.keys.sorted()) alg=\(h["alg"] ?? "nil") x5c.count=\(x5c.count)")
        for (i, c) in x5c.enumerated() {
            guard let der = Data(base64Encoded: c) else { continue }
            let subject = SecCertificateCreateWithData(nil, der as CFData).flatMap { SecCertificateCopySubjectSummary($0) as String? } ?? "?"
            let sha = SHA256.hash(data: der).map { String(format: "%02X", $0) }.joined()
            log("jws x5c[\(i)]: \(subject) sha256=\(sha)")
        }
        for k in p.keys.sorted() {
            let v = p[k]
            let type = v is String ? "string" : v is NSNumber ? "number" : v is NSNull ? "null" : "other"
            log("jws payload: \(k) (\(type)) = \(v.map { "\($0)" } ?? "nil")")
        }
        log("jws vs StoreKit: appAccountToken(StoreKit)=\(txn.appAccountToken?.uuidString ?? "nil") os=\(UIDevice.current.systemVersion)")
    }
    #endif
}
