package com.wh.hongniang.ui.screen

import androidx.compose.foundation.layout.*
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import com.wh.hongniang.i18n.t
import com.wh.hongniang.net.Api
import com.wh.hongniang.ui.theme.*
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

/**
 * 大厅：App 内嵌的网页（WebView）。
 * 地址由后台给（GET /modules/hall，env HALL_H5_URL），没给就加载 Web 端的 /site/#/hall-embed，
 * URL 携带 token 免登录（用 App 的身份），页面内自行导航，其它 tab 保持原生。
 *
 * 只打开我们自己的网页（[Api.isOwnWebUrl]）：后台给的地址不是自己的就不用它；
 * 大厅页里点出去的链接、让 App 全屏打开的网页也一样，不是自己的一律不开。
 */
@Composable
fun HallScreen(
    modifier: Modifier = Modifier,
    onOpenChat: (convId: String, targetId: String, title: String) -> Unit = { _, _, _ -> },
    onOpenWeb: (url: String, title: String, landscape: Boolean) -> Unit = { _, _, _ -> },
    /** 大厅 tab 是否当前可见（各 tab 常驻，只有可见时才接管返回键） */
    active: Boolean = true,
    /** 大厅网页要打开别的原生页面（群聊页、另一个内嵌网页）：给的是导航路由 */
    onNav: (String) -> Unit = {},
) {
    // 网页里选文件（领队在大厅里点进自己的线路改内容时会选视频）
    val fileChooser = rememberWebFileChooser()
    var url by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(Unit) {
        val webviewPkg = if (android.os.Build.VERSION.SDK_INT >= 26) {
            runCatching { android.webkit.WebView.getCurrentWebViewPackage()?.let { "${it.packageName} ${it.versionName}" } }.getOrNull()
        } else null
        GameLog.d("hall: start, base=${Api.BASE_URL} hasToken=${!Api.token.isNullOrEmpty()} webview=$webviewPkg sdk=${android.os.Build.VERSION.SDK_INT}")
        val cfg = runCatching {
            Api.request("/modules/hall")!!.jsonObject["url"]?.jsonPrimitive?.contentOrNull
        }.onFailure { GameLog.w("hall: GET /modules/hall failed: $it") }.getOrNull()
        val fallback = "${Api.BASE_URL}/site/#/hall-embed"
        // 地址后面要拼登录令牌，所以后台给的地址必须是我们自己的网页，否则当作没配
        val base = when {
            cfg.isNullOrEmpty() -> fallback
            Api.isOwnWebUrl(cfg) -> cfg
            else -> fallback.also { GameLog.w("hall: configured url is not our own site, ignored") }
        }
        val sep = if (base.contains("?")) "&" else "?"
        // lang：大厅网页跟 App 当前语言走（不带时网页按系统语言）
        url = withIndexCacheBuster("$base${sep}token=${Api.token ?: ""}&embed=1&lang=${com.wh.hongniang.i18n.I18n.lang}")
        GameLog.d("hall: load url=${url?.substringBefore("token=")}token=*** (cfg='${cfg ?: ""}')")
    }

    val u = url
    // 大厅 H5 内有子页面：系统返回键先让网页后退，退不了才交给系统
    var webView by remember { mutableStateOf<android.webkit.WebView?>(null) }
    var canGoBack by remember { mutableStateOf(false) }
    // H5 经桥打开的原生媒体查看器（看大图 / 播视频）
    var viewer by remember { mutableStateOf<Triple<List<List<com.wh.hongniang.ui.MediaItem>>, Int, Int>?>(null) }
    viewer?.let { (groups, g, idx) ->
        androidx.compose.ui.window.Dialog(
            onDismissRequest = { viewer = null },
            properties = androidx.compose.ui.window.DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false),
        ) {
            com.wh.hongniang.ui.MediaViewer(groups, g, idx) { viewer = null }
        }
    }
    // App 里切了语言：大厅网页换成新语言重新加载（只改地址里 hash 后的 lang 不会重新加载页面）
    val appLang = com.wh.hongniang.i18n.I18n.lang
    var loadedLang by remember { mutableStateOf(appLang) }
    LaunchedEffect(appLang, webView) {
        val w = webView ?: return@LaunchedEffect
        if (appLang == loadedLang) return@LaunchedEffect
        loadedLang = appLang
        w.evaluateJavascript("history.replaceState(history.state,'',location.href.replace(/([?&])lang=[\\w-]+/,'\$1lang=$appLang'));location.reload()", null)
    }
    androidx.activity.compose.BackHandler(enabled = active && canGoBack) { webView?.goBack() }
    // 切到大厅 tab：打一条尺寸/进度日志（黑屏时看这里是不是 0x0），并强制 WebView 重绘一次
    LaunchedEffect(active, webView) {
        val w = webView ?: return@LaunchedEffect
        if (active) {
            GameLog.d("hall: tab active, view=${w.width}x${w.height} visible=${w.isShown} layer=${w.layerType} hw=${w.isHardwareAccelerated} progress=${w.progress} url=${w.url?.substringBefore("token=")}")
            w.invalidate()
            // 页面侧自检：视口尺寸 / DOM 是否有内容 / 是否被判定为不可见。view 尺寸正常但仍黑屏时，用这条区分「没渲染」还是「画不出来」
            w.evaluateJavascript(
                "(function(){try{var h=function(s){var e=document.querySelector(s);if(!e)return null;var r=e.getBoundingClientRect();return Math.round(r.height)};" +
                    "return JSON.stringify({vw:innerWidth,vh:innerHeight,icb:document.documentElement.clientHeight,html:h('html'),body:h('body'),root:h('#root'),app:h('.app'),page:h('.page'),tabs:h('.top-tabs'),text:(document.body.innerText||'').length,vis:document.visibilityState,ua:(navigator.userAgent.match(/Chrome\\/[\\d.]+/)||[''])[0]})}catch(e){return 'err:'+e}})()",
            ) { GameLog.d("hall: dom $it") }
        }
    }

    if (u == null) {
        Box(modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
            Text(t("common.loading"), color = TextSub, fontSize = 13.sp)
        }
    } else {
        AndroidView(
            // AndroidView 官方建议：WebView 不裁剪、会越界铺底色，Compose 里必须 clipToBounds + clipToOutline
            modifier = modifier.fillMaxSize().clipToBounds(),
            factory = { ctx ->
                android.webkit.WebView(ctx).apply {
                    clipToOutline = true
                    settings.javaScriptEnabled = true
                    settings.domStorageEnabled = true
                    // 与页面底色一致（浅色主题），避免加载时闪一下别的颜色
                    setBackgroundColor(Bg.toArgb())
                    webViewClient = GameLog.webViewClient("hall", ownSiteOnly = true) { canGoBack = it }
                    // H5 的 console.log / JS 报错转到 logcat（tag=YGameXd），排查黑屏/点击无反应
                    webChromeClient = GameLog.chromeClient("hall", fileChooser)
                    // JS 桥（window.PeiwanNative）：H5 聊天入口唤起原生聊天页 / 小游戏唤起原生全屏网页
                    addJavascriptInterface(HallJsBridge(ctx, onOpenChat, onOpenWeb, onViewMedia = { groups, g, i -> viewer = Triple(groups, g, i) }, onNav = onNav), "PeiwanNative")
                    // 布局尺寸变化打日志：大厅黑屏时先确认 WebView 有没有拿到真实尺寸
                    addOnLayoutChangeListener { v, l, t, r, b, ol, ot, or, ob ->
                        if (r - l != or - ol || b - t != ob - ot) GameLog.d("hall: webview layout ${r - l}x${b - t}")
                    }
                    GameLog.d("hall: webview created, bridge PeiwanNative registered")
                    loadUrl(u)
                    webView = this
                }
            },
        )
    }
}

/**
 * 在 hash（#）之前加 _t 时间戳：让 index.html 请求每次都不同，绕过 WebView 对旧 index.html 的缓存
 * （旧 index 引用的旧 hash 资源部署后已删除 → 黑屏）。hash 后的路由参数不受影响。
 */
fun withIndexCacheBuster(url: String): String {
    val hashAt = url.indexOf('#')
    val head = if (hashAt >= 0) url.substring(0, hashAt) else url
    val tail = if (hashAt >= 0) url.substring(hashAt) else ""
    val sep = if (head.contains("?")) "&" else "?"
    return "$head${sep}_t=${System.currentTimeMillis()}$tail"
}

/** 大厅 H5 → 原生 的 JS 桥（JS 侧调用 PeiwanNative.openChat / openWeb / viewMediaGroups / shareText） */
private class HallJsBridge(
    private val ctx: android.content.Context,
    private val onOpenChat: (String, String, String) -> Unit,
    private val onOpenWeb: (String, String, Boolean) -> Unit,
    private val onViewMedia: (List<List<com.wh.hongniang.ui.MediaItem>>, Int, Int) -> Unit = { _, _, _ -> },
    private val onNav: (String) -> Unit = {},
) {
    private val main = android.os.Handler(android.os.Looper.getMainLooper())

    /**
     * H5 点图放大 / 点视频：原生全屏查看器（上下滑切帖子、左右滑切图、缩放、原生播放器）。
     * groupsJson: [[{type:image|video,url,cover}], ...] 按显示顺序的所有帖子；group/index = 点开的位置
     */
    @android.webkit.JavascriptInterface
    fun viewMediaGroups(groupsJson: String, group: String, index: String) {
        val itemSer = com.wh.hongniang.ui.MediaItem.serializer()
        val groups = runCatching {
            Api.json.decodeFromString(kotlinx.serialization.builtins.ListSerializer(kotlinx.serialization.builtins.ListSerializer(itemSer)), groupsJson)
        }.onFailure { GameLog.w("bridge.viewMediaGroups bad json: ${it.message}") }.getOrNull() ?: return
        val g = group.toIntOrNull() ?: 0
        val i = index.toIntOrNull() ?: 0
        GameLog.d("bridge.viewMediaGroups ${groups.size} groups, group=$g index=$i")
        android.os.Handler(android.os.Looper.getMainLooper()).post { onViewMedia(groups, g, i) }
    }

    /** 兼容：单条帖子的媒体 */
    @android.webkit.JavascriptInterface
    fun viewMedia(itemsJson: String, index: String) = viewMediaGroups("[$itemsJson]", "0", index)

    /**
     * 打开原生聊天页。convType 1 = 单聊（targetId 是对方的用户 id）；
     * 2 = 群聊（约单以后进线路群，targetId 是群 id）。别的不认。
     */
    @android.webkit.JavascriptInterface
    fun openChat(convId: String, convType: String, targetId: String, title: String) {
        GameLog.d("bridge.openChat conv=$convId type=$convType target=$targetId title=$title")
        when (convType.toIntOrNull() ?: 1) {
            1 -> main.post { onOpenChat(convId, targetId, title) }
            2 -> {
                val conv = convId.filter { it.isDigit() }
                val group = targetId.filter { it.isDigit() }
                if (conv.isEmpty() || group.isEmpty()) {
                    GameLog.w("bridge.openChat rejected: bad group conversation")
                    return
                }
                main.post { onNav(groupChatRoute(conv, group, title.take(60))) }
            }
            else -> GameLog.w("bridge.openChat rejected: convType=$convType is not supported")
        }
    }

    /**
     * 另开一页内嵌网页（[HnWebScreen]）：route 是网页里 # 后面的路径，开的一定是我们自己的网页。
     * 大厅这个网页容器不给摄像头、也不让跳去别的网站，所以真人认证（约单前要做）不能在这里面做，要另开一页。
     */
    @android.webkit.JavascriptInterface
    fun openH5(route: String) {
        GameLog.d("bridge.openH5 route=$route")
        if (route.length > 200 || !Regex("^/[A-Za-z0-9/_\\-?=&%.]*$").matches(route)) {
            GameLog.w("bridge.openH5 rejected: bad route")
            return
        }
        main.post { onNav(hnH5(route)) }
    }

    /** 「看地图」（相亲活动的集合地点）：开高德地图 App，没装就用系统浏览器开高德的网页。见 [openMapApp] */
    @android.webkit.JavascriptInterface
    fun openMap(lat: String, lng: String, name: String) {
        GameLog.d("bridge.openMap $lat,$lng")
        main.post { if (!openMapApp(ctx, lat, lng, name)) GameLog.w("bridge.openMap rejected or failed") }
    }

    /** 充值：用手机的系统浏览器打开我们自己的充值页（带一张充值凭条，不带登录身份）。见 [openOwnUrlInBrowser] */
    @android.webkit.JavascriptInterface
    fun openBrowser(url: String) {
        main.post { if (!openOwnUrlInBrowser(ctx, url)) GameLog.w("bridge.openBrowser rejected or failed") }
    }

    /**
     * 全屏打开一个网页（活动页、小游戏）：用独立的原生 WebView，不影响大厅页；orientation=landscape 时该页旋转为横屏。
     * 只开我们自己的网页（[Api.isOwnWebUrl]），别的地址不开。
     */
    @android.webkit.JavascriptInterface
    fun openWeb(url: String, title: String, orientation: String?) {
        GameLog.d("bridge.openWeb url=${url.substringBefore("token=")} title=$title orientation=$orientation")
        if (!Api.isOwnWebUrl(url)) {
            GameLog.w("bridge.openWeb rejected: not our own site")
            return
        }
        val landscape = orientation == "landscape"
        android.os.Handler(android.os.Looper.getMainLooper()).post {
            GameLog.d("bridge.openWeb -> navigate landscape=$landscape")
            onOpenWeb(url, title, landscape)
        }
    }

    /** 兼容两参调用（默认竖屏） */
    @android.webkit.JavascriptInterface
    fun openWeb(url: String, title: String) = openWeb(url, title, null)

    /** H5 分享：Android WebView 没有 navigator.share，走系统分享面板 */
    @android.webkit.JavascriptInterface
    fun shareText(text: String, title: String?) {
        GameLog.d("bridge.shareText ${text.take(60)}")
        android.os.Handler(android.os.Looper.getMainLooper()).post {
            val intent = android.content.Intent(android.content.Intent.ACTION_SEND).apply {
                type = "text/plain"
                if (!title.isNullOrBlank()) putExtra(android.content.Intent.EXTRA_SUBJECT, title)
                putExtra(android.content.Intent.EXTRA_TEXT, text)
            }
            runCatching {
                ctx.startActivity(android.content.Intent.createChooser(intent, t("common.share")).addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK))
            }.onFailure { GameLog.w("bridge.shareText failed: ${it.message}") }
        }
    }
}

/**
 * 小游戏/大厅 WebView 调试日志，logcat 过滤 tag=YGameXd 即可（tag 取得独特些，避免和系统里的 Game 日志混在一起）：
 * adb logcat -s YGameXd
 */
object GameLog {
    const val TAG = "YGameXd"
    fun d(msg: String) = android.util.Log.d(TAG, msg)
    fun w(msg: String) = android.util.Log.w(TAG, msg)
    fun e(msg: String, t: Throwable? = null) = android.util.Log.e(TAG, msg, t)

    /**
     * 页面加载 / 错误 / 渲染进程崩溃日志；
     * onCanGoBack：历史变化（含 hash 路由跳转）时回调网页能否后退，供系统返回键接管
     * ownSiteOnly：整页跳转只允许去我们自己的网页（[Api.isOwnWebUrl]），别的地址拦下不开。大厅页用；
     *   实人认证那个网页容器不能开这个，刷脸要跳到阿里云的页面。
     */
    fun webViewClient(scope: String, ownSiteOnly: Boolean = false, onCanGoBack: ((Boolean) -> Unit)? = null) = object : android.webkit.WebViewClient() {
        override fun shouldOverrideUrlLoading(view: android.webkit.WebView, request: android.webkit.WebResourceRequest): Boolean {
            if (!ownSiteOnly || !request.isForMainFrame) return false
            if (Api.isOwnWebUrl(request.url?.toString())) return false
            w("$scope: blocked navigation to a page that is not our own site: ${request.url?.scheme}://${request.url?.host}")
            return true
        }

        override fun onPageStarted(view: android.webkit.WebView, url: String?, favicon: android.graphics.Bitmap?) {
            d("$scope: page started ${url?.substringBefore("token=")}")
        }

        override fun onPageFinished(view: android.webkit.WebView, url: String?) {
            d("$scope: page finished ${url?.substringBefore("token=")} title='${view.title}' progress=${view.progress}")
            onCanGoBack?.invoke(view.canGoBack())
        }

        // hash 路由（#/xxx/1）切换不触发 onPageFinished，这里能拿到
        override fun doUpdateVisitedHistory(view: android.webkit.WebView, url: String?, isReload: Boolean) {
            onCanGoBack?.invoke(view.canGoBack())
        }

        override fun onReceivedError(view: android.webkit.WebView, request: android.webkit.WebResourceRequest, error: android.webkit.WebResourceError) {
            e("$scope: load error main=${request.isForMainFrame} url=${request.url} code=${error.errorCode} desc=${error.description}")
        }

        override fun onReceivedHttpError(view: android.webkit.WebView, request: android.webkit.WebResourceRequest, errorResponse: android.webkit.WebResourceResponse) {
            // 子资源（js/css）404 也要打出来：旧 index.html 引用已删除的 hash 文件就是这种表现
            e("$scope: http error ${errorResponse.statusCode} main=${request.isForMainFrame} url=${request.url}")
        }

        override fun onReceivedSslError(view: android.webkit.WebView, handler: android.webkit.SslErrorHandler, error: android.net.http.SslError) {
            e("$scope: ssl error $error")
            super.onReceivedSslError(view, handler, error)
        }

        override fun onRenderProcessGone(view: android.webkit.WebView, detail: android.webkit.RenderProcessGoneDetail): Boolean {
            e("$scope: render process gone crash=${detail.didCrash()}")
            return super.onRenderProcessGone(view, detail)
        }
    }

    /** H5 console 输出转 logcat。onFileChooser：网页里选文件时交给谁（见 rememberWebFileChooser）；不给就是不支持选文件 */
    fun chromeClient(
        scope: String,
        onFileChooser: ((android.webkit.ValueCallback<Array<android.net.Uri>>, android.webkit.WebChromeClient.FileChooserParams) -> Boolean)? = null,
    ) = object : android.webkit.WebChromeClient() {
        override fun onShowFileChooser(
            view: android.webkit.WebView, callback: android.webkit.ValueCallback<Array<android.net.Uri>>, params: android.webkit.WebChromeClient.FileChooserParams,
        ): Boolean = onFileChooser?.invoke(callback, params) ?: false

        override fun onConsoleMessage(m: android.webkit.ConsoleMessage): Boolean {
            val line = "$scope: [H5 ${m.messageLevel()}] ${m.message()} (${m.sourceId().substringAfterLast('/')}:${m.lineNumber()})"
            when (m.messageLevel()) {
                android.webkit.ConsoleMessage.MessageLevel.ERROR -> e(line)
                android.webkit.ConsoleMessage.MessageLevel.WARNING -> w(line)
                else -> d(line)
            }
            return true
        }
    }
}
