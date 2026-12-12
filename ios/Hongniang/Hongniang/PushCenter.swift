import SwiftUI
import UIKit
import UserNotifications

/*
 * Phone push (APNs). The agreement with the server is ios/对接约定-内购与推送.md, part 2; the server half is houduan/src/push/.
 *
 * What happens here:
 *   - the device token is handed to the server after every launch (once signed in) and whenever it changes: POST /api/push/token;
 *   - a tapped notification opens the page its `hn` part names (a chat, the "liked me" list, a notice page);
 *   - a notification for the chat that is on screen right now is not shown;
 *   - the App icon badge follows the unread total of the "messages" tab.
 * The server only pushes to a device that has no live WebSocket, so RootView closes the WebSocket when the App goes to the
 * background (WsClient.suspend) — otherwise the server would keep thinking this phone is listening.
 * Calls do not use VoIP pushes / CallKit: a call to someone who is offline cannot be set up; the callee gets an ordinary
 * notification saying who tried, and a tap opens the chat with the caller.
 */
@MainActor
final class PushCenter: NSObject, UNUserNotificationCenterDelegate {
    static let shared = PushCenter()

    /// APNs device token (hex) of this install, once iOS has handed it over
    private var deviceToken: String?
    /// Signed in and on the main screen: tokens may be handed in, taps may open pages
    private var ready = false
    /// "login token|device token" that the server has accepted during this run of the App
    private var uploaded: String?
    /// A notification tapped before the main screen was up (cold start): opened once it is
    private var pending: [String: String]?
    /// The chat on screen right now (conversation id), nil when no chat page is showing
    private var currentConvId: String?

    private func log(_ msg: String) { NSLog("[Push] %@", msg) }

    /// Which Apple gateway this build's tokens belong to. Builds installed from Xcode carry a development profile ("sandbox");
    /// TestFlight / App Store builds are "production" (App Store builds have no embedded profile at all).
    static let apnsEnv: String = {
        #if targetEnvironment(simulator)
        return "sandbox"
        #else
        guard let url = Bundle.main.url(forResource: "embedded", withExtension: "mobileprovision"),
              let data = try? Data(contentsOf: url),
              // The profile is a signed blob with a plain-text plist inside
              let text = String(data: data, encoding: .isoLatin1),
              let key = text.range(of: "<key>aps-environment</key>"),
              let open = text.range(of: "<string>", range: key.upperBound..<text.endIndex),
              let close = text.range(of: "</string>", range: open.upperBound..<text.endIndex) else { return "production" }
        return text[open.upperBound..<close.lowerBound] == "development" ? "sandbox" : "production"
        #endif
    }()

    // MARK: - Lifecycle

    /// From application(_:didFinishLaunchingWithOptions:): must be in place before launch finishes, or the tap that started the App is lost
    func install() {
        UNUserNotificationCenter.current().delegate = self
    }

    /// Signed in and on the main screen (permission to show notifications is asked in CallManager.start)
    func start() {
        ready = true
        UIApplication.shared.registerForRemoteNotifications()
        upload()
        // Give the main screen a moment to settle before putting a page on top of it
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.8) { self.openPending() }
    }

    /// The login identity changed or went away. The token is handed in again under the new identity
    /// (the server moves it: a token belongs to whoever handed it in last).
    func stop() {
        ready = false
        uploaded = nil
    }

    /// The App came to the front: an upload that failed earlier (no network) is tried again
    func onActive() {
        upload()
    }

    func didRegister(_ token: Data) {
        deviceToken = token.map { String(format: "%02x", $0) }.joined()
        log("device token …\(deviceToken?.suffix(6) ?? "") env=\(Self.apnsEnv)")
        upload()
    }

    func didFail(_ error: Error) {
        log("registerForRemoteNotifications failed: \(error.localizedDescription)")
    }

    private func upload() {
        guard ready, let token = deviceToken, let auth = Api.token, !auth.isEmpty else { return }
        let key = auth + "|" + token
        guard uploaded != key else { return }
        uploaded = key
        let version = "\(Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "")(\(Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? ""))"
        Task {
            struct Resp: Decodable { var ok: Bool?; var ready: Bool? }
            do {
                let r: Resp = try await Api.request("/push/token", method: "POST", body: ["platform": "ios", "token": token, "env": Self.apnsEnv, "appVersion": version])
                self.log("token handed in (server push ready=\(r.ready ?? false))")
            } catch {
                // Tried again the next time the App comes to the front
                if self.uploaded == key { self.uploaded = nil }
                self.log("token not handed in: \((error as? ApiError)?.msg ?? error.localizedDescription)")
            }
        }
    }

    // MARK: - Which chat is on screen

    func chatShown(_ convId: String) {
        currentConvId = convId
        // Reading the chat makes its notifications in Notification Center stale
        let thread = "conv-\(convId)"
        let center = UNUserNotificationCenter.current()
        center.getDeliveredNotifications { list in
            let ids = list.filter { $0.request.content.threadIdentifier == thread }.map(\.request.identifier)
            if !ids.isEmpty { center.removeDeliveredNotifications(withIdentifiers: ids) }
        }
    }

    func chatHidden(_ convId: String) {
        if currentConvId == convId { currentConvId = nil }
    }

    // MARK: - Badge

    /// The number on the App icon = the unread total of the "messages" tab (0 clears it)
    func setBadge(_ n: Int) {
        let n = max(0, n)
        if #available(iOS 16.0, *) {
            UNUserNotificationCenter.current().setBadgeCount(n) { _ in }
        } else {
            UIApplication.shared.applicationIconBadgeNumber = n
        }
    }

    // MARK: - UNUserNotificationCenterDelegate

    /// A notification arrives while the App is in front
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
                                            withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        let isPush = notification.request.trigger is UNPushNotificationTrigger
        let convId = Self.flatten(notification.request.content.userInfo["hn"])["convId"]
        Task { @MainActor in
            // Local notifications (the "incoming call" one) behave as before this delegate existed: not shown while the App is in front
            guard isPush else { completionHandler([]); return }
            // Already looking at that chat: the message appears in the page, no banner
            if let convId, convId == self.currentConvId { completionHandler([]); return }
            completionHandler([.banner, .list, .sound])
        }
    }

    /// The user tapped a notification
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                                            withCompletionHandler completionHandler: @escaping () -> Void) {
        let hn = Self.flatten(response.notification.request.content.userInfo["hn"])
        Task { @MainActor in
            if !hn.isEmpty {
                if self.ready { self.open(hn) } else { self.pending = hn }
            }
            completionHandler()
        }
    }

    /// The `hn` part of a notification as plain strings (numbers included), nothing nested
    nonisolated private static func flatten(_ any: Any?) -> [String: String] {
        guard let dict = any as? [String: Any] else { return [:] }
        var out: [String: String] = [:]
        for (k, v) in dict {
            if let s = v as? String { out[k] = s } else if let n = v as? NSNumber { out[k] = n.stringValue }
        }
        return out
    }

    // MARK: - Opening what was tapped

    private func openPending() {
        guard ready, let hn = pending else { return }
        pending = nil
        open(hn)
    }

    private func open(_ hn: [String: String]) {
        let kind = hn["kind"] ?? ""
        log("open kind=\(kind)")
        switch kind {
        case "chat", "match", "call":
            // Ids are digits only; anything else is not ours
            let convId = (hn["convId"] ?? "").filter(\.isNumber)
            let targetId = (hn["targetId"] ?? "").filter(\.isNumber)
            guard !convId.isEmpty, !targetId.isEmpty, convId != currentConvId else { return }
            let target = ChatTarget(convId: convId, convType: hn["convType"] == "2" ? 2 : 1, targetId: targetId, title: String((hn["title"] ?? "").prefix(40)))
            present(ChatRoomSheet(target: target))
        case "like":
            present(NavStack { HnWebPage(route: "/likes?tab=likedMe") })
        case "notice":
            // A path inside our own web app: starts with a single "/", plain characters only
            let link = hn["link"] ?? ""
            let allowed = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789/_-.?=&")
            guard link.hasPrefix("/"), !link.hasPrefix("//"), link.count <= 200, link.unicodeScalars.allSatisfy(allowed.contains) else { return }
            present(NavStack { HnWebPage(route: link) })
        default:
            break
        }
    }

    /// Put a page on top of whatever is showing (same way as presentTopup in CallView.swift: sheets hung on the root view
    /// would be hidden behind a chat that is already open full screen)
    private func present<V: View>(_ view: V) {
        guard let scene = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }).first(where: { $0.activationState == .foregroundActive })
                ?? UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }).first,
              let root = (scene.windows.first(where: { $0.isKeyWindow }) ?? scene.windows.first)?.rootViewController else { return }
        var top = root
        while let presented = top.presentedViewController { top = presented }
        let host = UIHostingController(rootView: view.environmentObject(AppState.current ?? AppState()))
        host.modalPresentationStyle = .fullScreen
        top.present(host, animated: true)
    }
}
