# Google Drive JMM store

Open **My maps**, select **Google Drive**, and choose **Connect Google Drive**. MindNote creates a **MindNote Maps** folder in the connected account. Connect to the same account on each device to see the same Drive store.

Use **Transfer** on a map to move it or copy it to the other store. Moving keeps the map’s ID. Copying creates an independent map with its own ID. Moving a map to Local sends its Drive revisions to Google Drive’s Trash. A device that already cached a removed Drive map keeps that archive in Local.

Drive maps are cached for offline editing. While MindNote is in the foreground and connected, it checks Drive every five seconds and queues uploads after local edits are saved. Incoming changes refresh an open map when you finish editing. Kanban lanes and cards are laid out again, and the map keeps its local viewport. Use **Sync now** to check immediately.

MindNote uses shared ancestors to merge independent edits by node, field, and sibling order. For example, edits to a card’s title and body and a move between columns can merge across three devices. When edits to the same content or sibling order cannot be merged, MindNote preserves the competing Drive versions and can save a **(local edits)** map under **Local**.

In **My maps → Google Drive**, choose **Revision history** on a map to see the shared version, competing versions, and earlier revisions. **Recover as local copy** makes a new map that you can open offline or use to bring individual nodes back into your working map. Earlier versions remain in the **MindNote Revision History** folder in Drive and use storage in the connected account. Older versions can also be recovered while they remain in Drive Trash.

## Google OAuth setup

1. In the Google Cloud project that owns MindNote’s OAuth clients, enable the Google Drive API (`drive.googleapis.com`) and configure Google Auth Platform. The API Library lists it under **Google Workspace**. Add the Google accounts that will test the app if the consent configuration is in testing mode. [Open the Google Drive API listing](https://console.cloud.google.com/apis/library/drive.googleapis.com)
2. Create an **Android** OAuth client using the package name and SHA-1 signing fingerprint of the APK. For the signed test build, use `com.example.mindmap.mindnote` and `83:A6:E6:B6:6D:06:73:79:1D:BC:83:EC:23:E6:3C:1B:BA:20:3D:0A`. A build signed with a different key needs its own Android client registration.
3. For browser access, serve MindNote on an HTTPS origin or localhost and create a **Web application** OAuth client in the same project. Register that exact origin. Enter the web client ID when MindNote asks for it, or set the public ID as the `content` of `meta[name="mindnote-google-oauth-client-id"]` in the published HTML to open Google sign-in directly. For `https://arietal.github.io/MindNote/`, the origin is `https://arietal.github.io` and the published HTML is `index.html` on `gh-pages`. The same deployment setting serves Drive and Calendar. Chrome may ask you to reconnect after closing the tab or when the token expires. The standalone file can still open JMMs offline.

MindNote uses Google’s `drive.file` scope for files it creates. It does not need the broader permission to browse all files in the account. Signed-in Android devices need Google Play services.

If sign-in completes and MindNote reports that the Drive API is disabled, select the project named in the error in the Google Cloud Console. Open the Drive API listing, choose **Enable**, and reconnect from MindNote.

## Google Calendar setup

Enable the Google Calendar API (`calendar-json.googleapis.com`) in the same project. Add the `https://www.googleapis.com/auth/calendar.readonly` scope in Google Auth Platform. Use the existing Android and web OAuth clients. A test project still uses its approved test users. The web app reuses its registered Drive client ID and asks for Calendar access separately.

In a month view, open **Calendars → Connect Google Calendar** and choose the calendars to show. Use **Sync now** to refresh. The last successful events for each viewed month are cached on that device and appear alongside local events without being written to the JMM. The hosted web app may ask you to reconnect when its Google session expires.
