# Android platform

WebView host with Node.js Mobile embedded.

## Structure

- `app/` — Android project (Kotlin, WebView, foreground service)
- `app/src/main/assets/mindmap.html` — the client HTML

## Notes

- Node.js Mobile AAR linked into the APK.
- Foreground service keeps the Node process alive.
- Stylus events bridged from MotionEvent to the page via JavascriptInterface.

## Testing changes to mindmap.html

Install the Android debug wrapper (1.0.27 or later). Save any open map, then tap the left arrow on the main map, pick the updated `mindmap.html`, and confirm **Load**. The wrapper copies the HTML to private app storage and uses it on subsequent launches. Only load a trusted MindNote build.

To return to the APK's copy, save your map, long-press the MindNote launcher icon, and choose **Restore bundled HTML**. JMM files still open through the left arrow. Changes to the native Android wrapper require a new APK.
