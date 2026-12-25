import CommandoControlKit
import ExpoModulesCore

public final class CommandoControlModule: Module {
  public func definition() -> ModuleDefinition {
    Name("CommandoControl")

    Constant("hasPreview") {
      #if DEBUG
      true
      #else
      false
      #endif
    }

    View(CommandoControlView.self) {
      Events("onClose", "onPhase")

      Prop("baseUrl") { (view: CommandoControlView, baseURL: URL?) in
        view.baseURL = baseURL
      }
      Prop("headers") { (view: CommandoControlView, headers: [String: String]?) in
        view.headers = headers ?? [:]
      }
      Prop("hostName") { (view: CommandoControlView, hostName: String?) in
        view.hostName = hostName
      }
      Prop("theme") { (view: CommandoControlView, colors: ThemeColors?) in
        view.theme = colors?.theme ?? .commando
      }
      Prop("preview") { (view: CommandoControlView, preview: Bool?) in
        view.preview = preview ?? false
      }

      OnViewDidUpdateProps { (view: CommandoControlView) in
        view.propsChanged()
      }
    }
  }
}

/// `ControlViewProps['theme']`: the app's own colours for the kit's screen.
struct ThemeColors: Record {
  @Field var background: UIColor?
  @Field var deck: UIColor?
  @Field var key: UIColor?
  @Field var keyQuiet: UIColor?
  @Field var border: UIColor?
  @Field var text: UIColor?
  @Field var textSoft: UIColor?
  @Field var muted: UIColor?
  @Field var accent: UIColor?
  @Field var accentInk: UIColor?
  @Field var good: UIColor?
  @Field var warning: UIColor?
  @Field var bad: UIColor?

  var theme: ControlTheme {
    let standard = ControlTheme.commando
    return ControlTheme(
      background: background ?? standard.background,
      deck: deck ?? standard.deck,
      key: key ?? standard.key,
      keyQuiet: keyQuiet ?? standard.keyQuiet,
      border: border ?? standard.border,
      text: text ?? standard.text,
      textSoft: textSoft ?? standard.textSoft,
      muted: muted ?? standard.muted,
      accent: accent ?? standard.accent,
      accentInk: accentInk ?? standard.accentInk,
      good: good ?? standard.good,
      warning: warning ?? standard.warning,
      bad: bad ?? standard.bad
    )
  }
}
