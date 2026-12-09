plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

val releaseVersionCode = (System.getenv("HIVEMIND_VERSION_CODE") ?: "1").toIntOrNull() ?: 1
val releaseVersionName = System.getenv("HIVEMIND_VERSION_NAME") ?: "1.0.0"
val defaultLanUrl = System.getenv("HIVEMIND_DEFAULT_URL") ?: "http://192.168.1.100:8000"

android {
    namespace = "dev.hivemind.app"
    compileSdk = 34

    defaultConfig {
        applicationId = "dev.hivemind.app"
        minSdk = 26
        targetSdk = 34
        versionCode = releaseVersionCode
        versionName = releaseVersionName
        buildConfigField("String", "DEFAULT_LAN_URL", "\"$defaultLanUrl\"")
    }

    buildFeatures {
        buildConfig = true
    }

    signingConfigs {
        create("release") {
            val ksPath = System.getenv("HIVEMIND_KEYSTORE")
            if (!ksPath.isNullOrBlank()) {
                storeFile = file(ksPath)
                storePassword = System.getenv("HIVEMIND_STORE_PASS") ?: ""
                keyAlias = System.getenv("HIVEMIND_KEY_ALIAS") ?: "hivemind"
                keyPassword = System.getenv("HIVEMIND_KEY_PASS") ?: ""
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            val hasKs = !System.getenv("HIVEMIND_KEYSTORE").isNullOrBlank()
            if (hasKs) {
                signingConfig = signingConfigs.getByName("release")
            }
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("com.google.android.material:material:1.12.0")
    implementation("androidx.swiperefreshlayout:swiperefreshlayout:1.1.0")
}
