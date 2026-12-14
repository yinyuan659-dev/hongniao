import PhotosUI
import SwiftUI

/// 一机一号注册：头像+昵称+年纪+性别，账号自动生成，无密码
struct RegisterView: View {
    @EnvironmentObject var state: AppState
    @State private var nickname = ""
    /// 年纪用滚轮选择而不是输入（与网页一致），nil = 未选择
    @State private var age: Int?
    @State private var showAgeSheet = false
    @State private var pendingAge = 22
    @State private var gender = 0
    @State private var loading = false
    @State private var error = ""
    @State private var avatarData: Data?
    @State private var showAgreement = false
    @State private var agreementIsPrivacy = false
    /// 刷脸找回（网页）
    @State private var showRecover = false
    /// Log in with the 11-digit account number (server: houduan/src/auth/account-login.rules.ts). The entry is always here and
    /// the same for everybody; the server only lets in accounts an administrator put on its list.
    @State private var showAccountLogin = false
    @State private var accountNo = ""
    @State private var accountError = ""
    @State private var accountBusy = false

    var body: some View {
        VStack(spacing: 16) {
            Spacer()

            Text(t("app.name"))
                .font(.system(size: 34, weight: .semibold))
                .tracking(8)
                .foregroundStyle(Theme.gold)
                .padding(.bottom, 8)

            CompatPhotoPicker(kind: .images, onPicked: { datas in
                avatarData = datas.first
            }) {
                ZStack {
                    Circle()
                        .fill(Theme.bg3)
                        .frame(width: 84, height: 84)
                        .overlay(Circle().stroke(Theme.goldDim, lineWidth: 1))
                    if let avatarData, let image = UIImage(data: avatarData) {
                        Image(uiImage: image)
                            .resizable()
                            .scaledToFill()
                            .frame(width: 84, height: 84)
                            .clipShape(Circle())
                    } else {
                        Text(t("register.chooseAvatar"))
                            .font(.caption2)
                            .foregroundStyle(Theme.textSub)
                    }
                }
            }
            .padding(.bottom, 8)

            field(t("register.nickname"), text: $nickname)
            // 年纪：点击弹滚轮选择
            Button {
                pendingAge = age ?? 22
                showAgeSheet = true
            } label: {
                HStack {
                    Text(age.map { t("register.ageN", ["n": $0]) } ?? t("register.agePick"))
                        .foregroundStyle(age == nil ? Theme.textSub : Theme.text)
                    Spacer()
                    Text("›").font(.system(size: 20)).foregroundStyle(Theme.textDim)
                }
                .padding(13)
                .background(RoundedRectangle(cornerRadius: 14).fill(Theme.bg3))
            }
            .buttonStyle(.plain)

            VStack(alignment: .leading, spacing: 8) {
                Text(t("register.genderHint"))
                    .font(.caption)
                    .foregroundStyle(Theme.textSub)
                HStack(spacing: 12) {
                    genderItem(1, t("register.male"))
                    genderItem(2, t("register.female"))
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            if !error.isEmpty {
                Text(error)
                    .font(.caption)
                    .foregroundStyle(Theme.danger)
            }

            Button(action: submit) {
                Text(loading ? t("register.creating") : t("register.enter"))
                    .font(.system(size: 16, weight: .semibold))
                    .tracking(4)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 14)
                    .background(
                        RoundedRectangle(cornerRadius: 14)
                            .fill(LinearGradient(colors: [Theme.gold, Theme.gold2], startPoint: .leading, endPoint: .trailing))
                    )
                    .foregroundStyle(Color.black.opacity(0.85))
            }
            .disabled(loading)
            .padding(.top, 8)

            // 换了手机：做过真人认证的，刷脸回到原来的号（网页，内嵌打开；样稿 design/05-recover.html）
            Button { showRecover = true } label: {
                HStack(spacing: 10) {
                    VStack(alignment: .leading, spacing: 3) {
                        Text("换了手机？已有账号").font(.system(size: 14, weight: .semibold)).foregroundStyle(Theme.text)
                        Text("做过真人认证的，刷脸就能回到原来的号").font(.caption2).foregroundStyle(Theme.textSub)
                    }
                    Spacer(minLength: 6)
                    Text("刷脸找回")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(Theme.accent)
                        .lineLimit(1)
                        .fixedSize()
                        .padding(.horizontal, 14).padding(.vertical, 6)
                        .overlay(Capsule().stroke(Theme.accent, lineWidth: 1))
                }
                .padding(.horizontal, 14).padding(.vertical, 12)
                .background(RoundedRectangle(cornerRadius: 14).fill(Theme.bg3))
            }
            .buttonStyle(.plain)

            Button { accountNo = ""; accountError = ""; showAccountLogin = true } label: {
                Text("已有账号？输入账号登录")
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(Theme.accent)
                    .padding(.vertical, 4)
            }
            .buttonStyle(.plain)

            Text(t("register.noPasswordIos"))
                .font(.caption)
                .foregroundStyle(Theme.textSub)
                .multilineTextAlignment(.center)
                .lineSpacing(4)

            // 18 岁限制 + 协议入口
            VStack(spacing: 3) {
                Text(t("register.adultsOnly"))
                    .font(.caption2)
                    .foregroundStyle(Theme.textSub)
                HStack(spacing: 0) {
                    Text(t("register.agreePrefix"))
                        .font(.caption2)
                        .foregroundStyle(Theme.textSub)
                    Text(t("register.userAgreement"))
                        .font(.caption2)
                        .foregroundStyle(Theme.accent)
                        .onTapGesture { agreementIsPrivacy = false; showAgreement = true }
                    Text(t("register.and"))
                        .font(.caption2)
                        .foregroundStyle(Theme.textSub)
                    Text(t("register.privacyPolicy"))
                        .font(.caption2)
                        .foregroundStyle(Theme.accent)
                        .onTapGesture { agreementIsPrivacy = true; showAgreement = true }
                }
            }
            .padding(.top, 2)

            Spacer()
        }
        .padding(24)
        .sheet(isPresented: $showAgreement) {
            AgreementSheet(isPrivacy: agreementIsPrivacy)
        }
        // 刷脸找回：网页。?dev= 把本机的设备号带给网页，找回成功后挂到账号上的是这台手机
        .fullScreenCover(isPresented: $showRecover) {
            NavStack {
                HnWebPage(route: "/recover?dev=\(Api.deviceId)")
            }
            .environmentObject(state)
        }
        .sheet(isPresented: $showAccountLogin) {
            VStack(alignment: .leading, spacing: 14) {
                Text("输入账号登录").font(.system(size: 18, weight: .semibold)).foregroundStyle(Theme.text)
                Text("账号是 11 位数字，在原来那台手机的「我的 → 账号与安全」里能看到。")
                    .font(.caption).foregroundStyle(Theme.textSub).lineSpacing(3)
                TextField("", text: $accountNo, prompt: Text("11 位账号").foregroundColor(Theme.textSub))
                    .keyboardType(.numberPad)
                    .padding(13)
                    .background(RoundedRectangle(cornerRadius: 14).fill(Theme.bg3))
                    .foregroundStyle(Theme.text)
                    .onChange(of: accountNo) { v in
                        let digits = String(v.filter { $0.isNumber }.prefix(11))
                        if digits != v { accountNo = digits }
                    }
                if !accountError.isEmpty {
                    Text(accountError).font(.caption).foregroundStyle(Theme.danger).fixedSize(horizontal: false, vertical: true)
                }
                Button(action: loginWithAccount) {
                    Text(accountBusy ? "正在登录…" : "登录")
                        .font(.system(size: 16, weight: .semibold))
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 13)
                        .background(RoundedRectangle(cornerRadius: 14).fill(LinearGradient(colors: [Theme.gold, Theme.gold2], startPoint: .leading, endPoint: .trailing)))
                        .foregroundStyle(Color.black.opacity(0.85))
                }
                .disabled(accountBusy || accountNo.count != 11)
                .opacity(accountNo.count == 11 ? 1 : 0.5)
                Spacer(minLength: 0)
            }
            .padding(22)
            .compatDetents(height: 330)
            .compatSheetBackground(Theme.bg2)
        }
        // 年纪滚轮：底部弹层，取消/确定（与编辑资料一致）
        .sheet(isPresented: $showAgeSheet) {
            VStack(spacing: 0) {
                HStack {
                    Button(t("common.cancel")) { showAgeSheet = false }
                        .font(.system(size: 14)).foregroundStyle(Theme.textSub)
                    Spacer()
                    Text(t("profile.pickAge")).font(.system(size: 15, weight: .semibold)).foregroundStyle(Theme.text)
                    Spacer()
                    Button(t("common.ok")) { age = pendingAge; showAgeSheet = false }
                        .font(.system(size: 14, weight: .semibold)).foregroundStyle(Theme.accent)
                }
                .padding(16)
                Picker("", selection: $pendingAge) {
                    ForEach(18...70, id: \.self) {
                        Text("\($0)").foregroundStyle(Theme.text).tag($0)
                    }
                }
                .pickerStyle(.wheel)
            }
            .compatDetents(height: 300)
            .compatSheetBackground(Theme.bg2)
        }
    }

    private func field(_ label: String, text: Binding<String>) -> some View {
        TextField("", text: text, prompt: Text(label).foregroundColor(Theme.textSub))
            .padding(13)
            .background(RoundedRectangle(cornerRadius: 14).fill(Theme.bg3))
            .foregroundStyle(Theme.text)
    }

    private func genderItem(_ value: Int, _ label: String) -> some View {
        Button {
            gender = value
        } label: {
            Text(label)
                .tracking(2)
                .frame(maxWidth: .infinity)
                .padding(.vertical, 13)
                .background(RoundedRectangle(cornerRadius: 14).fill(Theme.bg3))
                .overlay(
                    RoundedRectangle(cornerRadius: 14)
                        .stroke(gender == value ? Theme.gold : Color(white: 0.2), lineWidth: 1)
                )
                .foregroundStyle(gender == value ? Theme.gold : Theme.textSub)
        }
    }

    /// POST /api/auth/account { deviceId, account }: on success this phone is attached to that account, exactly like after a face recovery.
    private func loginWithAccount() {
        guard accountNo.count == 11, !accountBusy else { return }
        accountBusy = true
        accountError = ""
        Task {
            do {
                let resp: EnterResp = try await Api.request("/auth/account", method: "POST", body: ["deviceId": Api.deviceId, "account": accountNo])
                guard resp.registered, let token = resp.token, let user = resp.user else { throw ApiError(code: 0, msg: "没有登录上，请再试一次") }
                Api.token = token
                Api.did = resp.did
                showAccountLogin = false
                state.user = user
                state.stage = .main
            } catch {
                accountError = (error as? ApiError)?.msg ?? error.localizedDescription
            }
            accountBusy = false
        }
    }

    private func submit() {
        guard let avatarData else {
            error = t("register.needAvatar")
            return
        }
        guard !nickname.trimmingCharacters(in: .whitespaces).isEmpty, let age, gender != 0 else {
            error = t("register.errFields")
            return
        }
        loading = true
        error = ""
        Task {
            do {
                let avatarUrl = try await Api.uploadAvatar(avatarData)
                let resp: EnterResp = try await Api.request("/auth/register", method: "POST", body: [
                    "deviceId": Api.deviceId,
                    "nickname": nickname.trimmingCharacters(in: .whitespaces),
                    "age": age,
                    "gender": gender,
                    "avatar": avatarUrl,
                ])
                Api.token = resp.token
                Api.did = resp.did
                state.user = resp.user
                state.stage = .main
                // 通过 TA 的专属邀请页装的：主页出现后直接打开 TA 的个人主页（RootView 监听 openUserHome）
                if let inviter = resp.inviter {
                    try? await Task.sleep(nanoseconds: 600_000_000)
                    CallManager.shared.openUserHome = inviter.id
                } else {
                    // 否则先去 AI 红娘那里做资料收集
                    try? await Task.sleep(nanoseconds: 600_000_000)
                    state.openInterview = true
                }
            } catch {
                self.error = error.localizedDescription
            }
            loading = false
        }
    }
}
