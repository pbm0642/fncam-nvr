import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
}

android {
    namespace = "com.aivideo.app"
    compileSdk = 36

    defaultConfig {
        applicationId = "com.fncam.app"
        minSdk = 24
        targetSdk = 35
        versionCode = 7
        versionName = "2.3.0"
    }

    buildFeatures {
        compose = true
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
}

kotlin {
    compilerOptions {
        jvmTarget.set(JvmTarget.JVM_17)
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("com.google.android.material:material:1.12.0")
    implementation("androidx.constraintlayout:constraintlayout:2.1.4")
    implementation("androidx.drawerlayout:drawerlayout:1.2.0")
    implementation("androidx.recyclerview:recyclerview:1.3.2")
    implementation("androidx.lifecycle:lifecycle-runtime-ktx:2.8.7")

    // Jetpack Compose + Mochi Compose (Liquid Glass + iOS Fluid UI)
    implementation(platform("androidx.compose:compose-bom:2026.02.00"))
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.foundation:foundation")
    implementation("androidx.activity:activity-compose:1.10.1")
    implementation("org.jetbrains.kotlinx:kotlinx-collections-immutable:0.5.2")
    implementation("io.github.feice11:mochi-compose:0.7.1")
    implementation("io.github.feice11:mochi-ios:0.7.1")
    implementation("io.github.feice11:mochi-icons:0.7.1")

    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.9.0")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")

    implementation("androidx.media3:media3-exoplayer:1.4.1")
    implementation("androidx.media3:media3-exoplayer-hls:1.4.1")
    implementation("androidx.media3:media3-ui:1.4.1")
    implementation("androidx.media3:media3-datasource-okhttp:1.4.1")
}
