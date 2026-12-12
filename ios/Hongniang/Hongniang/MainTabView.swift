import SwiftUI

/// 主壳：广场 / 大厅 / + / 消息 / 我的（抖音式文字底栏）
struct MainTabView: View {
    @State private var tab = 0
    @State private var showPublish = false
    @State private var meKey = 0
    @State private var unreadTotal = 0
    @ObservedObject private var tabBarVis = TabBarVisibility.shared
    @ObservedObject private var matchCenter = MatchCenter.shared

    var body: some View {
        VStack(spacing: 0) {
            ZStack {
                PlazaView().opacity(tab == 0 ? 1 : 0).allowsHitTesting(tab == 0)
                HallView().opacity(tab == 1 ? 1 : 0).allowsHitTesting(tab == 1)
                MessagesView().opacity(tab == 2 ? 1 : 0).allowsHitTesting(tab == 2)
                // 每次切到「我的」重建刷新（余额/资料保持最新）
                MeView().id(meKey).opacity(tab == 3 ? 1 : 0).allowsHitTesting(tab == 3)
            }
            .frame(maxHeight: .infinity)

            // 有子页面被 push 时隐藏底栏（全屏沉浸）
            if tabBarVis.depth <= 0 {
                bottomBar
            }
        }
        // 大厅是 WebView：H5 里聚焦输入框弹键盘时，SwiftUI 的键盘避让会把整个 VStack 压缩、底栏被顶到键盘上方。
        // WKWebView 自己会滚动让输入框可见，所以大厅 tab 下不做键盘避让；其它 tab 的原生输入保持默认。
        .ignoresSafeArea(.keyboard, edges: tab == 1 ? .bottom : [])
        .background(Theme.bg.ignoresSafeArea())
        .fullScreenCover(isPresented: $showPublish) {
            PublishView()
        }
        .task {
            await refreshUnread()
            _ = WsClient.shared.addListener { frame in
                let op = frame["op"] as? String
                // conv_refresh：消息列表有变化（群的免打扰开关、进群退群、活动提醒看过了…）；ws_reopen：断线后重新连上，补拉一次；再就是来了一条活动提醒
                if op == "msg" || op == "conv_refresh" || op == "ws_reopen" || isEventNotice(frame) {
                    Task { await refreshUnread() }
                }
            }
        }
        // 聊天页关掉了：读过的消息不该还算未读，角标重新算
        .onReceive(NotificationCenter.default.publisher(for: .hnChatClosed)) { _ in
            Task { await refreshUnread() }
        }
        .onChange(of: tab) { _ in
            // 切换页面停止广场列表内正在播放的视频
            FeedVideoCenter.pauseCurrent()
            Task { await refreshUnread() }
        }
        .onChange(of: showPublish) { shown in
            if shown { FeedVideoCenter.pauseCurrent() }
        }
        // 有人喜欢了我 / 互相喜欢了 / 看过喜欢列表：角标重新算
        .onChange(of: matchCenter.version) { _ in
            Task { await refreshUnread() }
        }
    }

    /// 「消息」上的数字 = 没读的消息 + 新喜欢我的人 + 没看的活动提醒
    private func refreshUnread() async {
        let convs: [ConversationItem] = (try? await Api.request("/im/conversations")) ?? []
        let sum: MatchSummary? = try? await Api.request("/match/summary")
        let notice: EventNoticeSummary? = try? await Api.request("/event/notices/summary")
        // 开了免打扰的群不算。分开几步写：一长串加在一起 Swift 的类型检查容易超时
        let msgs = convs.reduce(0) { $0 + ($1.muted == true ? 0 : ($1.unread ?? 0)) }
        let likes = sum?.likedMeNew ?? 0
        let notices = notice?.unread ?? 0
        unreadTotal = msgs + likes + notices
        // The App icon shows the same number (PushCenter.swift)
        PushCenter.shared.setBadge(unreadTotal)
    }

    private var bottomBar: some View {
        HStack(spacing: 0) {
            tabItem(t("tab.plaza"), 0)
            tabItem(t("tab.hall"), 1)
            // 发布动态：玫红渐变 + 白色加号
            Button { showPublish = true } label: {
                Text("+")
                    .font(.system(size: 24, weight: .semibold))
                    .foregroundStyle(.white)
                    .frame(width: 44, height: 30)
                    .background(RoundedRectangle(cornerRadius: 9).fill(Theme.accentGrad))
            }
            .buttonStyle(.plain)
            .frame(maxWidth: .infinity)
            tabItem(t("tab.messages"), 2, badge: unreadTotal)
            tabItem(t("tab.me"), 3)
        }
        .padding(.top, 10)
        .padding(.bottom, 4)
        .background(Theme.bg2.ignoresSafeArea(edges: .bottom))
    }

    private func tabItem(_ label: String, _ idx: Int, badge: Int = 0) -> some View {
        Button {
            if idx == 3 && tab != 3 { meKey += 1 }
            tab = idx
        } label: {
            ZStack(alignment: .topTrailing) {
                Text(label)
                    .font(.system(size: 15, weight: tab == idx ? .bold : .regular))
                    .foregroundStyle(tab == idx ? Theme.text : Theme.textSub)
                if badge > 0 {
                    // 未读角标（红色正圆数字）
                    Text(badge > 99 ? "99+" : "\(badge)")
                        .font(.system(size: 9)).foregroundStyle(.white)
                        .padding(.horizontal, 4)
                        .frame(minWidth: 15, minHeight: 15)
                        .background(Capsule().fill(Theme.accent))
                        .offset(x: 16, y: -8)
                }
            }
            .frame(maxWidth: .infinity)
        }
        .buttonStyle(.plain)
    }
}
