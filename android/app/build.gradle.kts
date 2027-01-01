plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}
android {
    namespace = "com.twinlink.companion"
    compileSdk = 34
    defaultConfig {
        applicationId = "com.twinlink.companion"
        minSdk = 26
        targetSdk = 34
        versionCode = 5
        versionName = "0.2.3"
    }
    buildTypes {
        release {
            isMinifyEnabled = false
            // TODO(发布): 配置正式签名 keystore（见 README），切勿把 keystore 提交进仓库
        }
    }
    compileOptions { sourceCompatibility = JavaVersion.VERSION_17; targetCompatibility = JavaVersion.VERSION_17 }
    kotlinOptions { jvmTarget = "17" }
    lint { abortOnError = false }
}
dependencies {
    implementation("com.google.zxing:core:3.5.3") // 二维码编解码：解码（扫码/相册/收图识别）+ 生成热点 Wi-Fi 二维码
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20240303") // JVM 单测里 org.json 的真实实现（真机用系统自带）
}
