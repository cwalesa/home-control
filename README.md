# Home

A phone remote for a house that already works with Alexa. It runs scenes, custom actions and spoken announcements.

- `index.html` is the whole app. Open it on an iPhone, tap Share, then Add to Home Screen.
- `script/` is the private half. It runs in the owner's Google Apps Script and passes requests to Alexa through [Voice Monkey](https://voicemonkey.io).
- `qrcode.js` draws the code that connects a phone. It is qrcode-generator 1.4.4 by Kazuhiko Arase, MIT license.

There are no keys in this repository. Each connected device keeps its own copy of the house key, and the Voice Monkey token stays in the script's private settings. Until a device is connected, the page shows a sample house.

To connect from scratch: run `setup` in the script, open the app within 15 minutes, and choose Settings, then Connect this browser.
