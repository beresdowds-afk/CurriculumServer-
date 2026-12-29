# Curriculum Server ASAM/TDAA Native Android Companion

## Platform Capability Boundary (Web PWA vs. Native Android)

| Capability | Web / PWA (`TeacherAsamAttendancePanel`) | Native Android Companion (`apps/asam-android-companion`) |
| --- | --- | --- |
| Phone OTP & CSUID resolution | Supported | Supported (`AsamOnboardingRepository`) |
| Automatic ECDSA P-256 device identity | Web Crypto SubtleCrypto (non-extractable in-browser key) | `AndroidKeyStore` hardware-backed ECDSA P-256 (`AsamDeviceKeystoreManager`) |
| Explicit geolocation consent & foreground readiness | Supported (`navigator.geolocation`) | Supported (`ACCESS_FINE_LOCATION` + `ACCESS_BACKGROUND_LOCATION`) |
| **Background OS campus entry/exit geofencing** | **Not reliable in background browser tabs** | **Supported via Play Services `GeofencingClient` (`AsamGeofenceManager`)** |
| Offline queue + automatic signed sync | Foreground only | **Supported via `WorkManager` (`AsamOfflineSyncWorker`)** |
| QR workstation tablet approval & independent tablet keygen | Supported | Supported (separate AndroidKeyStore aliases for phone vs. tablet) |

## Remaining Build, Signing & Distribution Prerequisites

This directory establishes the minimal viable native Kotlin module wired to the live `/api/v1/asam/*` HTTP contracts. Because this workspace container is a Node.js web build environment without the Android SDK / Gradle daemon installed, the following release engineering tasks remain before Play Store / Managed Google Play distribution:

1. **Gradle Wrapper & Android SDK Build**: Add `settings.gradle.kts`, root `build.gradle.kts`, and run `./gradlew assembleRelease` in a CI runner with Android SDK 35 + JDK 17.
2. **Release Signing Keystore**: Provision an upload keystore in Google Play App Signing / KMS (never committed to Git).
3. **Google Play Integrity API**: Configure the GCP Cloud Project number and server-side token verification for `play_integrity_verified` attestation status.
4. **Interactive Screens**: Bind Jetpack Compose onboarding, CameraX QR scanner, and runtime permission-rationale dialogs to `AsamOnboardingRepository` and `AsamGeofenceManager`.
5. **MDM / Enterprise Distribution**: Publish the school workstation tablet build via Managed Google Play or school MDM so `mdmManaged=true` is enforced on managed school tablets.
