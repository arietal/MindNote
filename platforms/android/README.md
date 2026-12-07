# Android platform

WebView host with Node.js Mobile embedded.

## Structure

- `app/` — Android project (Kotlin, WebView, foreground service)
- `app/src/main/assets/mindmap.html` — the client HTML

## Notes

- Node.js Mobile AAR linked into the APK.
- Foreground service keeps the Node process alive.
- Stylus events bridged from MotionEvent to the page via JavascriptInterface.
