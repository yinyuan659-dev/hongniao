plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.android)
    alias(libs.plugins.kotlin.compose)
    alias(libs.plugins.kotlin.serialization)
}

// 正式签名（上应用商店用）。**签名文件和密码都不进仓库**：
//   签名文件：android/keystore/hongniang-release.jks（被 .gitignore 的 *.jks 挡着；它的指纹就是 App 备案里填的那个，正式包必须用它签）。
//             想用别处的文件，设环境变量 HN_KS_FILE。
//   密码：只从环境变量 HN_KS_PASS 读（编之前临时放进去、编完清掉；值在不入库的《企业资料与凭据》第 11 节）。
//         HN_KEY_ALIAS 不给就是 hongniang；HN_KEY_PASS 不给就和 HN_KS_PASS 一样（这个签名文件是 PKCS12，两个密码本来就是同一个）。
// 没给密码、或者签名文件不在（别的电脑、Mac 上）：release 还是用 debug 签名，照样编得过——**那样编出来的包不能上架**，构建时会说一句。
val hnKsFile = file(System.getenv("HN_KS_FILE") ?: rootProject.file("keystore/hongniang-release.jks").path)
val hnKsPass: String = System.getenv("HN_KS_PASS") ?: ""
val hnReleaseSigned = hnKsPass.isNotEmpty() && hnKsFile.isFile

android {
    namespace = "com.wh.hongniang"
    compileSdk = 36

    defaultConfig {
        applicationId = "com.wh.hongniang"
        minSdk = 24
        targetSdk = 35
        // 每次往应用商店传新包，versionCode 都要比上一次大。1 / 1.0 是以前挂在网站上的测试包（debug 签名）
        versionCode = 2
        versionName = "1.0.1"

        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }

    signingConfigs {
        if (hnReleaseSigned) {
            create("release") {
                storeFile = hnKsFile
                storePassword = hnKsPass
                keyAlias = System.getenv("HN_KEY_ALIAS") ?: "hongniang"
                keyPassword = System.getenv("HN_KEY_PASS") ?: hnKsPass
                // 三种签名都带上：v1 是老办法（最低支持的是安卓 7，本来可以不带，带上是为了应用商店和备案核对工具里那些只认 v1 的），v2 / v3 是现在的
                enableV1Signing = true
                enableV2Signing = true
                enableV3Signing = true
            }
        }
    }

    buildTypes {
        debug {
            // 关闭可调试标志：ART 恢复全部运行时优化，流畅度等同 Release
            // （需要断点调试时临时改回 true 再 Sync）
            isDebuggable = false
        }
        release {
            // 先不混淆，保证功能稳定；Release 本身已去掉 Compose 调试开销，流畅度大幅提升
            isMinifyEnabled = false
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
            // 给了正式签名的密码就用正式签名（上架用）；没给就还是 debug 签名（只能自己装着试）
            signingConfig = signingConfigs.getByName(if (hnReleaseSigned) "release" else "debug")
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_11
        targetCompatibility = JavaVersion.VERSION_11
    }
    kotlinOptions {
        jvmTarget = "11"
    }
    buildFeatures {
        compose = true
        buildConfig = true
    }
}

// 编 release 包时说清楚这一次用的是哪种签名（免得把 debug 签名的包当成能上架的传出去）
gradle.taskGraph.whenReady {
    if (allTasks.any { it.path == ":app:packageRelease" }) {
        logger.lifecycle(
            if (hnReleaseSigned) "[一线牵] release 用正式签名：${hnKsFile.name}"
            else "[一线牵] ⚠ release 用的是 debug 签名（没设 HN_KS_PASS，或者找不到 ${hnKsFile.path}）：这个包不能上架"
        )
    }
}

dependencies {

    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.lifecycle.runtime.ktx)
    implementation(libs.androidx.activity.compose)
    implementation(platform(libs.androidx.compose.bom))
    implementation(libs.androidx.ui)
    implementation(libs.androidx.ui.graphics)
    implementation(libs.androidx.ui.tooling.preview)
    implementation(libs.androidx.material3)
    implementation(libs.okhttp)
    implementation(libs.kotlinx.serialization.json)
    implementation(libs.androidx.navigation.compose)
    implementation(libs.coil.compose)
    implementation(libs.coil.video)
    // 聊天里的动图（GIF / 动态 WebP）用 coil-gif 的 ImageDecoderDecoder / GifDecoder
    implementation(libs.coil.gif)
    implementation(libs.stream.webrtc)
    implementation(libs.telephoto.zoomable.coil)
    implementation(libs.media3.exoplayer)
    implementation(libs.media3.ui)
    implementation(libs.zxing.embedded)
    implementation(libs.zxing.core)
    implementation(libs.camerax.camera2)
    implementation(libs.camerax.lifecycle)
    implementation(libs.camerax.view)
    testImplementation(libs.junit)
    androidTestImplementation(libs.androidx.junit)
    androidTestImplementation(libs.androidx.espresso.core)
    androidTestImplementation(platform(libs.androidx.compose.bom))
    androidTestImplementation(libs.androidx.ui.test.junit4)
    debugImplementation(libs.androidx.ui.tooling)
    debugImplementation(libs.androidx.ui.test.manifest)
}