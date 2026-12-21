# BouncyCastle (the self-updater's Ed25519, core/UpdateVerify.kt): its
# SHA512Digest asks CryptoServicesRegistrar to check "crypto service
# constraints", which allow everything unless an application installs some
# (this one never does). Dropping the call lets R8 drop the registrar and
# what it drags in (DH/DSA parameter classes, property parsing): ~20 KB.
-assumenosideeffects class org.bouncycastle.crypto.CryptoServicesRegistrar {
    public static void checkConstraints(org.bouncycastle.crypto.CryptoServiceProperties);
}

# JNI entry points and the methods invoked from native worker threads.
-keep class org.thenets.mumbleneo.nativeclient.NativeJni { native <methods>; }
-keep class org.thenets.mumbleneo.nativeclient.NativeCallbacks { *; }

# The Android TLS trust manager is loaded by the Rust platform verifier.
-keep class org.rustls.platformverifier.** { *; }

# JNI entry points and packet construction for the media codecs.
-keep class org.thenets.mumbleneo.nativeclient.media.NativeMedia { native <methods>; }
-keep class org.thenets.mumbleneo.nativeclient.media.NativeVideoPacket { *; }
# Protobuf Lite's MessageSchema looks up generated fields by their wire
# schema names, including on the first ConnectOptions serialization.
-keepclassmembers class * extends com.google.protobuf.GeneratedMessageLite {
    <fields>;
}
