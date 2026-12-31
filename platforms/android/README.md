# Android platform

The Kotlin app hosts the offline MindNote HTML in a WebView. It connects the editor to Android file pickers, attachment viewers and editors, and the share sheet.

- [Android project](app-project)
- [Bundled HTML](app-project/app/src/main/assets/mindmap.html)

## Testing changes to mindmap.html

Install the Android app. Save any open map, then tap the left arrow on the main map, pick the updated `mindmap.html`, and confirm **Load**. The wrapper copies the HTML to private app storage and uses it on subsequent launches. Only load a trusted MindNote build.

To return to the APK's copy, save your map, long-press the MindNote launcher icon, and choose **Restore bundled HTML**. JMM files still open through the left arrow. Changes to the native Android wrapper require a new APK.
