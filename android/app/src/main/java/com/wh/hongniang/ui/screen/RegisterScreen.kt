package com.wh.hongniang.ui.screen

import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.KeyboardOptions
import com.wh.hongniang.ui.noRippleClick
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import coil.compose.AsyncImage
import com.wh.hongniang.i18n.t
import com.wh.hongniang.net.Api
import com.wh.hongniang.net.ApiException
import com.wh.hongniang.net.EnterResp
import com.wh.hongniang.net.UserProfile
import kotlinx.coroutines.launch
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * 一机一号注册：头像+昵称+年纪+性别，账号自动生成
 *
 * onAccountLogin: logged in with the 11-digit account number instead of registering (POST /api/auth/account, rules in
 * houduan/src/auth/account-login.rules.ts). The entry is always here and the same for everybody; the server only lets in
 * accounts an administrator put on its list (there is no password, so that list is normally empty).
 */
@Composable
fun RegisterScreen(onDone: (UserProfile) -> Unit, onRecover: () -> Unit = {}, onAccountLogin: (UserProfile) -> Unit = {}) {
    var nickname by rememberSaveable { mutableStateOf("") }
    // 0 = 未选择；年纪用滚轮选择而不是输入（与网页一致）
    var age by rememberSaveable { mutableStateOf(0) }
    var showAgePicker by remember { mutableStateOf(false) }
    var gender by rememberSaveable { mutableStateOf(0) }
    var loading by rememberSaveable { mutableStateOf(false) }
    var error by rememberSaveable { mutableStateOf("") }
    var avatarUri by remember { mutableStateOf<Uri?>(null) }
    var showAgreement by remember { mutableStateOf(false) }
    var agreementIsPrivacy by remember { mutableStateOf(false) }
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val pickImage = rememberLauncherForActivityResult(ActivityResultContracts.GetContent()) { uri ->
        if (uri != null) avatarUri = uri
    }
    // Log in with the 11-digit account number
    var showAccountLogin by remember { mutableStateOf(false) }
    var accountNo by remember { mutableStateOf("") }
    var accountError by remember { mutableStateOf("") }
    var accountBusy by remember { mutableStateOf(false) }

    /** POST /api/auth/account { deviceId, account }: on success this phone is attached to that account, exactly like after a face recovery */
    fun loginWithAccount() {
        if (accountNo.length != 11 || accountBusy) return
        accountBusy = true
        accountError = ""
        scope.launch {
            try {
                val data = Api.request(
                    "/auth/account", "POST",
                    buildJsonObject {
                        put("deviceId", Api.deviceId)
                        put("account", accountNo)
                    },
                )
                val resp = Api.json.decodeFromJsonElement(EnterResp.serializer(), data!!)
                val u = resp.user
                if (!resp.registered || resp.token == null || u == null) throw ApiException(0, "没有登录上，请再试一次")
                Api.token = resp.token
                Api.did = resp.did
                showAccountLogin = false
                onAccountLogin(u)
            } catch (e: ApiException) {
                // The server's own sentence: this account cannot be logged into on a new device / this device already has an account
                accountError = e.message ?: "没有登录上，请再试一次"
            } catch (e: java.io.IOException) {
                accountError = t("common.networkError")
            } catch (e: Exception) {
                accountError = "没有登录上，请再试一次"
            } finally {
                accountBusy = false
            }
        }
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            // 小屏手机上内容比一屏高（多了「刷脸找回」那一行）：能滚；放得下时照样居中
            .verticalScroll(rememberScrollState())
            .padding(24.dp),
        verticalArrangement = Arrangement.Center,
    ) {
        Text(
            text = t("app.name"),
            style = MaterialTheme.typography.headlineLarge,
            color = MaterialTheme.colorScheme.primary,
            modifier = Modifier.align(Alignment.CenterHorizontally),
        )
        Spacer(Modifier.height(24.dp))

        Surface(
            modifier = Modifier
                .size(84.dp)
                .align(Alignment.CenterHorizontally)
                .noRippleClick { pickImage.launch("image/*") },
            shape = CircleShape,
            color = MaterialTheme.colorScheme.surfaceVariant,
            border = androidx.compose.foundation.BorderStroke(1.dp, MaterialTheme.colorScheme.outline),
        ) {
            if (avatarUri != null) {
                AsyncImage(
                    model = avatarUri,
                    contentDescription = t("register.avatar"),
                    contentScale = ContentScale.Crop,
                    modifier = Modifier.fillMaxSize(),
                )
            } else {
                Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                    Text(t("register.chooseAvatar"), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
            }
        }
        Spacer(Modifier.height(20.dp))

        OutlinedTextField(
            value = nickname,
            onValueChange = { if (it.length <= 30) nickname = it },
            label = { Text(t("register.nickname")) },
            singleLine = true,
            modifier = Modifier.fillMaxWidth(),
        )
        Spacer(Modifier.height(12.dp))

        // 年纪：点击弹滚轮选择（外观对齐上面的 OutlinedTextField）
        Box(
            Modifier.fillMaxWidth().height(56.dp)
                .border(1.dp, MaterialTheme.colorScheme.outline, RoundedCornerShape(4.dp))
                .noRippleClick { showAgePicker = true }
                .padding(horizontal = 16.dp),
            contentAlignment = Alignment.CenterStart,
        ) {
            Text(
                if (age > 0) t("register.ageN", "n" to age) else t("register.agePick"),
                color = if (age > 0) MaterialTheme.colorScheme.onSurface else MaterialTheme.colorScheme.onSurfaceVariant,
                style = MaterialTheme.typography.bodyLarge,
            )
            Text("›", color = MaterialTheme.colorScheme.onSurfaceVariant, style = MaterialTheme.typography.titleMedium, modifier = Modifier.align(Alignment.CenterEnd))
        }
        Spacer(Modifier.height(16.dp))

        Text(t("register.genderHint"), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        Spacer(Modifier.height(8.dp))
        Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            listOf(1 to t("me.male"), 2 to t("me.female")).forEach { (value, label) ->
                OutlinedButton(
                    onClick = { gender = value },
                    modifier = Modifier.weight(1f),
                    border = BorderStroke(
                        1.dp,
                        if (gender == value) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.outline,
                    ),
                ) {
                    Text(label, color = if (gender == value) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant)
                }
            }
        }

        if (error.isNotEmpty()) {
            Spacer(Modifier.height(12.dp))
            Text(error, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall)
        }

        Spacer(Modifier.height(24.dp))
        Button(
            onClick = {
                if (avatarUri == null) {
                    error = t("register.needAvatar")
                    return@Button
                }
                if (nickname.isBlank() || age == 0 || gender == 0) {
                    error = t("register.errFields")
                    return@Button
                }
                loading = true
                error = ""
                scope.launch {
                    try {
                        val bytes = context.contentResolver.openInputStream(avatarUri!!)!!.use { it.readBytes() }
                        val avatarUrl = Api.uploadAvatar(bytes)
                        val data = Api.request(
                            "/auth/register", "POST",
                            buildJsonObject {
                                put("deviceId", Api.deviceId)
                                put("nickname", nickname.trim())
                                put("age", age)
                                put("gender", gender)
                                put("avatar", avatarUrl)
                            },
                        )
                        val resp = Api.json.decodeFromJsonElement(EnterResp.serializer(), data!!)
                        Api.token = resp.token
                        Api.did = resp.did
                        onDone(resp.user!!)
                        // 通过 TA 的专属邀请页装的：进主页后直接打开 TA 的个人主页（MainActivity 监听 openUserHome）
                        resp.inviter?.let { com.wh.hongniang.rtc.CallManager.openUserHome.value = it.id }
                    } catch (e: Exception) {
                        error = e.message ?: t("register.failed")
                    } finally {
                        loading = false
                    }
                }
            },
            enabled = !loading,
            modifier = Modifier.fillMaxWidth(),
        ) {
            Text(if (loading) t("register.creating") else t("register.enter"))
        }

        // 换了手机：做过真人认证的，刷脸回到原来的号（网页，内嵌打开；样稿 design/05-recover.html）
        Spacer(Modifier.height(14.dp))
        Row(
            Modifier.fillMaxWidth()
                .border(1.dp, MaterialTheme.colorScheme.outline, RoundedCornerShape(14.dp))
                .noRippleClick(onRecover)
                .padding(horizontal = 14.dp, vertical = 12.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(Modifier.weight(1f)) {
                Text("换了手机？已有账号", style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurface)
                Spacer(Modifier.height(2.dp))
                Text("做过真人认证的，刷脸就能回到原来的号", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            Text(
                "刷脸找回", color = MaterialTheme.colorScheme.primary, style = MaterialTheme.typography.labelLarge, maxLines = 1,
                modifier = Modifier.padding(start = 10.dp)
                    .border(1.dp, MaterialTheme.colorScheme.primary, RoundedCornerShape(15.dp))
                    .padding(horizontal = 14.dp, vertical = 6.dp),
            )
        }

        // Log in with the 11-digit account number. Always shown, the same for everybody; whether a number gets in is the server's decision.
        Spacer(Modifier.height(10.dp))
        Text(
            "已有账号？输入账号登录", color = MaterialTheme.colorScheme.primary, style = MaterialTheme.typography.labelLarge,
            modifier = Modifier.align(Alignment.CenterHorizontally)
                .noRippleClick { accountNo = ""; accountError = ""; showAccountLogin = true }
                .padding(horizontal = 12.dp, vertical = 6.dp),
        )

        Spacer(Modifier.height(10.dp))
        Text(
            t("register.noPassword"),
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.align(Alignment.CenterHorizontally),
        )

        Spacer(Modifier.height(8.dp))
        Text(
            t("register.adultsOnly"),
            style = MaterialTheme.typography.labelSmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.align(Alignment.CenterHorizontally),
        )
        Row(modifier = Modifier.align(Alignment.CenterHorizontally)) {
            Text(t("register.agreePrefix"), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            Text(
                t("register.userAgreement"),
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.primary,
                modifier = Modifier.noRippleClick { agreementIsPrivacy = false; showAgreement = true },
            )
            Text(t("register.and"), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            Text(
                t("register.privacyPolicy"),
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.primary,
                modifier = Modifier.noRippleClick { agreementIsPrivacy = true; showAgreement = true },
            )
        }
    }

    if (showAgreement) {
        AgreementDialog(isPrivacy = agreementIsPrivacy, onClose = { showAgreement = false })
    }
    if (showAccountLogin) {
        AlertDialog(
            // While the request is on its way the dialog stays (its answer decides what happens next)
            onDismissRequest = { if (!accountBusy) showAccountLogin = false },
            containerColor = MaterialTheme.colorScheme.surfaceContainer,
            title = { Text("输入账号登录", style = MaterialTheme.typography.titleMedium, color = MaterialTheme.colorScheme.onSurface) },
            text = {
                Column {
                    Text(
                        "账号是 11 位数字，在原来那台手机的「我的 → 账号与安全」里能看到。",
                        style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    Spacer(Modifier.height(12.dp))
                    OutlinedTextField(
                        value = accountNo,
                        // ASCII digits only, at most 11
                        onValueChange = { v -> accountNo = v.filter { it in '0'..'9' }.take(11); accountError = "" },
                        placeholder = { Text("11 位账号") },
                        singleLine = true,
                        enabled = !accountBusy,
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                        modifier = Modifier.fillMaxWidth(),
                    )
                    if (accountError.isNotEmpty()) {
                        Spacer(Modifier.height(8.dp))
                        Text(accountError, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall)
                    }
                }
            },
            confirmButton = {
                TextButton(onClick = { loginWithAccount() }, enabled = !accountBusy && accountNo.length == 11) {
                    Text(if (accountBusy) "正在登录…" else "登录")
                }
            },
            dismissButton = {
                TextButton(onClick = { showAccountLogin = false }, enabled = !accountBusy) { Text(t("common.cancel")) }
            },
        )
    }
    if (showAgePicker) {
        AgePickerSheet(
            initial = if (age > 0) age else 22,
            onDismiss = { showAgePicker = false },
            onConfirm = { age = it; showAgePicker = false },
        )
    }
}
