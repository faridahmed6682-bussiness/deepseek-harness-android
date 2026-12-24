plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}
val ciVersionCode = System.getenv("ANDROID_VERSION_CODE")?.trim()?.toIntOrNull() ?: 1
val ciVersionName = System.getenv("ANDROID_VERSION_NAME")?.trim()?.takeIf { it.isNotEmpty() } ?: "1.0.0"
val ksPath = System.getenv("ANDROID_KEYSTORE_PATH")?.trim()?.takeIf { it.isNotEmpty() }
val requirePinned = System.getenv("ANDROID_REQUIRE_PINNED_SIGNING")?.trim()?.lowercase() == "true"
if (requirePinned && ksPath == null) {
    error("ANDROID_REQUIRE_PINNED_SIGNING=true but ANDROID_KEYSTORE_PATH unset; refusing ephemeral debug signing")
}
android {
    namespace = "com.farid.harnessagent"
    compileSdk = 35
    defaultConfig {
        applicationId = "com.farid.harnessagent"
        minSdk = 26
        targetSdk = 35
        versionCode = ciVersionCode
        versionName = ciVersionName
    }
    signingConfigs {
        create("release") {
            if (ksPath != null) {
                storeFile = file(ksPath)
                storePassword = System.getenv("ANDROID_KEYSTORE_PASSWORD")
                keyAlias = System.getenv("ANDROID_KEY_ALIAS")
                keyPassword = System.getenv("ANDROID_KEY_PASSWORD")
                storeType = System.getenv("ANDROID_KEYSTORE_TYPE")?.trim()?.uppercase() ?: "PKCS12"
            }
        }
    }
    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            signingConfig = if (ksPath != null) signingConfigs.getByName("release")
                            else signingConfigs.getByName("debug")
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
    packaging { resources { excludes += "/META-INF/{AL2.0,LGPL2.1}" } }
}
dependencies {
    testImplementation("junit:junit:4.13.2")
}
