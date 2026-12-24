plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.example.mindmap"
    compileSdk = 34

    defaultConfig {
        applicationId = "com.example.mindmap"
        minSdk = 24
        targetSdk = 34
        versionCode = 1
        versionName = "1.0"
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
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
    implementation("jp.wasabeef:richeditor-android:2.0.0")
}

tasks.register("lintHtml") {
    doLast {
        val html = file("src/main/assets/mindmap.html").readText()
        val match = Regex("<script>([\\s\\S]*?)</script>").find(html)
            ?: throw GradleException("no <script> in mindmap.html")
        val js = File("/tmp/mindmap-lint.js")
        js.writeText(match.groupValues[1])
        exec {
            commandLine("node", "--check", js.absolutePath)
        }
        println("HTML syntax OK")
    }
}
tasks.register("sanity") {
    dependsOn("lintHtml")
    doLast {
        exec {
            workingDir = rootDir
            commandLine("npm", "run", "test:sanity")
        }
    }
}
tasks.named("preBuild") { dependsOn("lintHtml", "sanity") }
