# CommandoControlKit

Remote control of a Mac from an iPhone, iPad or iPhone Duo, as one view controller an app can
present. Two apps use it today: Commando (`apps/mobile`, React Native) and Commando Control
(`apps/control`, SwiftUI).

```
ControlViewController ── /ws/control ──> Commando daemon ──pipe──> helper app on the Mac
      (this kit)                             (server/)               (apps/control-host)
```

| Folder | What it is |
| --- | --- |
| `Sources/CommandoControlProtocol` | The wire contract, Foundation only. The Mac helper builds the same files. |
| `Sources/CommandoControlKit` | The iOS client: socket, video, audio, input, and the screen itself. |

It needs iOS 16.4, has no dependencies and no resources, and knows nothing about hosts,
pairing or settings of the app around it.

## Show it

```swift
import CommandoControlKit

let endpoint = ControlEndpoint(
    baseURL: URL(string: "http://studio.tail-1a2b.ts.net:4310")!,
    headers: ["Authorization": "Bearer \(token)"]   // or ["Cookie": …] for a signed-in session
)
let controller = ControlViewController(session: ControlSession(endpoint: endpoint))
controller.title = "Studio"                         // shown until the Mac sends its own name
controller.modalPresentationStyle = .fullScreen
controller.onClose = { [weak self] in self?.dismiss(animated: true) }
present(controller, animated: true)
```

The controller connects once it knows its size, reconnects by itself, and explains what is
wrong when it cannot. Set `controller.theme` to use the app's own colours.

**Present it full screen.** UIKit asks only the presented controller whether to hide the status
bar and home indicator, which screen edges belong to the app, and whether to lock a mouse
pointer. Inside another container those answers get lost, and edge drags meant for the Mac
leave the app instead.

**Keep the session.** `ControlSession` is the connection. Hold on to it across rotation,
folding and re-renders; making a new one takes the Mac over from the old one. Call
`disconnect()` when the screen goes away for another reason than `onClose`: the Mac then puts its
windows back at once instead of after a grace period.

## What the app must provide

- `NSAppTransportSecurity`: the daemon speaks http over Tailscale. Allow arbitrary loads and
  add an insecure-http exception for `ts.net` with subdomains; leave out
  `NSAllowsLocalNetworking`, which switches arbitrary loads off.
- `NSFaceIDUsageDescription`, for unlocking the Mac with a password saved on the device.
- All interface orientations, and the UIScene life cycle (required by the iOS 27 SDK, and what
  lets the app fill the unfolded iPhone Duo).

## Link it

- **Swift Package Manager:** add this folder as a local package and link `CommandoControlKit`.
- **CocoaPods / React Native:** `CommandoControlKit.podspec` builds both folders as one module.
  In an Expo app, list the podspec in the wrapping module's `expo-module.config.json`; see
  `apps/mobile/modules/commando-control`. Because there is no separate protocol module there, kit files
  import it behind `#if canImport(CommandoControlProtocol)`.

The protocol may only grow in ways older apps and helpers can ignore: unknown messages are
skipped, new fields are optional.
