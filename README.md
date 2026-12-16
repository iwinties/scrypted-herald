# Herald TV for Scrypted

Send a doorbell alert to the TV, show a live camera, and use the TV remote to trigger a Scrypted automation. The plugin talks directly to [Herald TV](https://github.com/iwinties/herald) over its paired HTTPS API. Home Assistant, MQTT and the TvOverlay compatibility listener are optional.

Each TV appears as a **Notifier**. A camera monitor appears as a **Switch**. Each reply, such as **Coming**, appears as a **Binary Sensor**. A shared notifier can coordinate a single reply across several TVs.

## Install

In Scrypted Management Console, open **Plugins -> Install**, search for **`scrypted-herald`** (or **Herald TV**), and click **Install**.

The Scrypted server must be able to reach the TV on your LAN (normally port 7979). Install [Herald TV](https://github.com/iwinties/herald) 0.9.0 or newer (0.9.2+ for Amazon Fire TV running Fire OS 7 or 8; Fire OS 6 and Vega OS are not supported) with overlay permission enabled. On TV, you can sideload the Standard APK with AFTVnews Downloader code **`7352769`**.

## Install from source

Use Node.js 24, npm and OpenSSL on a Linux development machine.

```sh
git clone https://github.com/iwinties/scrypted-herald.git
cd scrypted-herald
npm ci
npm test
```

The build creates `dist/plugin.zip`. To install on your own Scrypted server, replace `scrypted.example.net` below with the same trusted host and port for both commands. The [Scrypted development tools](https://developer.scrypted.app/plugins.html) use an administrator login and accept self-signed server certificates. Use a trusted network.

```sh
npx scrypted login scrypted.example.net:10443
npm run deploy -- scrypted.example.net:10443
```

Repeat the build and deploy commands when testing local changes.

## Pair a TV

1. In Scrypted, add a device through **Herald TV or reply group**. Give it a name and select a discovered TV or enter its host and optional port. Manual entry works across subnets where multicast is unavailable.
2. Open the new TV's settings. Compare the fingerprint with the one on the TV. Enter the 16 characters from the **TV screen** in **Verify TV**. Stop if they differ.
3. Choose **Show pairing code on TV**. Enter all six digits within two minutes. If the TV already shows a pairing code for an app or script, enter that code directly.
4. Choose **Send test notification**. In Scrypted Automations, select this TV as a notification action and supply a title and body. Try a text notification before switching existing automations to this target.

Pairing grants full script access to the TV. Scrypted stores the bearer token, pinned public key and configured camera URLs in plugin storage. Protect that storage and its backups. Use read-only camera credentials. Discovery only suggests addresses. Changing the address requires the same TV ID and key.

## Show a doorbell camera and answer from the remote

1. In the camera's Scrypted Rebroadcast settings, copy the RTSP rebroadcast URL. Replace `localhost` with the Scrypted server's LAN address. The TV connects to the camera stream directly. Keep the port and stream path intact.
2. Paste it into **Default camera** on the TV notifier. RTSPS and an explicit HTTP(S) WebRTC WHEP endpoint also work. Keep URLs containing credentials private. A WebRTC viewer page is different from a WHEP endpoint.
3. Enable **Doorbell replies** to add **Coming** and **Leave it** alongside Expand and Dismiss. Choose the default Look, category and sound. Send a test card.
4. In **Automations**, add a device event for the binary sensor named, for example, **Living room · default · Coming**. Set the trigger condition to `eventData === true`. Start with a harmless notification action.
5. Select the waving hand on the TV. The sensor goes high for half a second and resets. The condition filters out the reset. The package icon selects Leave it. Expand and Dismiss are local TV controls.

The green check acknowledges acceptance by the plugin. The action runs independently in Scrypted. Verify any speaker, intercom or other downstream result separately. This plugin does not send talkback audio to cameras.

On compatible receivers the buttons float in the lower corner. Other receivers use labeled controls. Herald Free allows four total buttons on 0.9.0. Pro allows six. The TV enforces paid Looks and features. The plugin never removes a reply to fit the limit.

### One reply across multiple TVs

Pair two to eight TVs with Herald Pro. Configure a camera and identical reply IDs, labels, icons and order on each. Add another **Herald TV or reply group** device. Leave the TV address blank, select the members and enter the shared profile name (normally `default`). Use the **group** notifier for the ring and the **group** sensors for the response.

The first valid claimed press wins. A failed or ambiguous claim leaves the reply unconfirmed. An incomplete group send clears the attempted cards where possible. A new notification opens a new session. Recreate the group if you change its replies or membership.

## Advanced profiles and monitors

**Replace profiles (JSON)** replaces every saved profile for that TV, including the default. Keep a private copy before editing. The field stays blank after saving. Paste a complete JSON object, or `{}` to reset to text. The following addresses are examples.

```json
{
  "default": {
    "look": "viewport",
    "category": "doorbell",
    "sound": "chime",
    "duration": 30,
    "video": { "url": "rtsp://192.0.2.10:8554/door" },
    "replies": [
      { "id": "coming", "label": "Coming", "icon": "mdi:hand-wave" },
      {
        "id": "leave",
        "label": "Leave it",
        "icon": "mdi:package-variant-closed"
      }
    ]
  },
  "delivery": {
    "icon": "mdi:package-variant-closed",
    "sound": "speech"
  },
  "outside": {
    "mode": "wall",
    "streams": [
      { "whep": "https://camera.example.net/front/whep" },
      { "mjpeg": "http://192.0.2.12/side.mjpeg" },
      { "snapshot": "http://192.0.2.13/garden.jpg" }
    ]
  }
}
```

- **Notifications** use `default` unless a Scrypted script selects another saved profile. For example, call `await tv.sendNotification("Delivery", { body: "At the door", data: { herald: { profile: "delivery" } } })` on the notifier. Unknown profile names fail. Notification data cannot inject a URL, script or button action.
- **Media** on a notification without a camera is converted from a Scrypted MediaObject to a JPEG up to 1 MiB. String URLs are ignored. Oversized or unconvertible images are omitted with a warning. Camera profiles take precedence over images.
- **Sound** accepts `none`, `chime` or `speech`. Speech reads the card on the TV. Omitting sound inherits the TV style's sound. Speech requires explicit selection. The Scrypted `silent` option suppresses both. Timed cards accept 3–90 seconds.
- **Monitors** use a named profile with 1–16 streams and mode `single`, `rotate` or `wall`. Turn the resulting switch on to open the view and off to close it. A monitor can have its own shared list of replies. Use exactly one of `url` (RTSP or RTSPS), `whep`, `mjpeg` or `snapshot` per source. An RTSPS source can include `cert_sha256` for its certificate.
- **Recovery** after a restart or event gap drops old replies. Send a fresh card or cycle a monitor switch to rearm the buttons. Each TV uses at most one active long poll. Repeated intentional presses can trigger separate actions on a single TV.

## Disconnect

Turn off monitors and choose **Revoke pairing on TV** before removing a TV from Scrypted. If the TV is unreachable, use **Forget local pairing** and remove Scrypted under **Pairing & clients** on the TV. For a changed key, verify the TV's identity and add it again. Never accept an unexpected fingerprint.

## Testing

`npm test` type-checks the plugin, runs the local tests and builds the Scrypted bundle. The integration test also needs Linux, Docker, JDK 17 and a [Herald 0.9.2 source checkout](https://github.com/iwinties/herald/tree/d9d1490c910c3c9826fad3953e269c002b50b774).

```sh
HERALD_SOURCE=../herald npm run test:host
```

The runner downloads test dependencies and builds temporary JVM fixtures. A disposable container with networking disabled runs the plugin in Scrypted Server with three loopback receivers. Two synthetic screens can press buttons. A third counts notifications from real Scrypted Automations. The test checks pairing, monitor control, single and shared replies, replay handling and device removal. It does not exercise multicast discovery, video decoding, remote hardware or Android rendering.

[Apache License 2.0](LICENSE)
