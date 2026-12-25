# Commando Control

A small standalone app around [`packages/control-kit`](../../packages/control-kit): a list of
Macs, pairing, and the kit's remote-control screen. The Commando app has the same screen
built in; this one shows that the kit works without React Native, and is the quickest way
to run it.

Open `CommandoControl.xcodeproj` and run, or from the repo root:

```sh
xcodebuild -project apps/control/CommandoControl.xcodeproj -scheme CommandoControl \
  -destination 'platform=iOS Simulator,name=iPhone Duo' build
```

Files added under `CommandoControl/` or `CommandoControlTests/` join the project by themselves.

## Adding a Mac

- **QR code:** on the Mac, Commando → Pair a phone, then scan it here.
- **By hand:** the address (`studio.tail-1a2b.ts.net`, `100.64.0.7:4310`) with a pairing code
  or an access token (`COMMANDO_TOKEN`). The address field also takes a whole
  `commando://pair?…` link.

The app does not register the `commando://` scheme, so scanning with the iPhone's Camera
keeps opening the Commando app. Macs and their tokens are kept in this device's keychain.

## Connecting at launch

Debug builds connect straight away when started with an address and a token:

```sh
xcrun simctl launch <udid> com.commando.control -controlURL http://127.0.0.1:4410 -controlToken <token>
```

`-controlPreview` instead shows the interface with the kit's stand-in Mac.
