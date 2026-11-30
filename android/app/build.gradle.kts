plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.aivideo.app"
    compileSdk = 34

    defaultConfig {
        applicationId = "com.fncam.app"
        minSdk = 24
        targetSdk = 34
        versionCode = 5
        versionName = "2.2.1"
    }

    signingConfigs {
        val ksFile = file("fncam-signing.p12")
        if (ksFile.exists()) {
            getByName("debug") {
                storeFile = ksFile
                storeType = "PKCS12"
                storePassword = System.getenv("FNCAM_STORE_PASSWORD") ?: "fncam2026"
                keyAlias = System.getenv("FNCAM_KEY_ALIAS") ?: "fncam"
                keyPassword = System.getenv("FNCAM_KEY_PASSWORD") ?: "fncam2026"
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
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
    implementation("androidx.constraintlayout:constraintlayout:2.1.4")
    implementation("androidx.drawerlayout:drawerlayout:1.2.0")
    implementation("androidx.recyclerview:recyclerview:1.3.2")
    implementation("androidx.lifecycle:lifecycle-runtime-ktx:2.8.4")

    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.8.1")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")

    implementation("androidx.media3:media3-exoplayer:1.4.1")
    implementation("androidx.media3:media3-exoplayer-hls:1.4.1")
    implementation("androidx.media3:media3-ui:1.4.1")
    implementation("androidx.media3:media3-datasource-okhttp:1.4.1")
}

