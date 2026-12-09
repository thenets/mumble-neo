# Nothing reflective in the app: no JavaScript interface objects, no
# serialisation. The defaults (proguard-android-optimize.txt) suffice.

# BouncyCastle (the self-updater's Ed25519, core/UpdateVerify.kt): its
# SHA512Digest asks CryptoServicesRegistrar to check "crypto service
# constraints", which allow everything unless an application installs some
# (this one never does). Dropping the call lets R8 drop the registrar and
# what it drags in (DH/DSA parameter classes, property parsing): ~20 KB.
-assumenosideeffects class org.bouncycastle.crypto.CryptoServicesRegistrar {
    public static void checkConstraints(org.bouncycastle.crypto.CryptoServiceProperties);
}
