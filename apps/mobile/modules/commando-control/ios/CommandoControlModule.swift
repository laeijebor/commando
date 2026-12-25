import ExpoModulesCore

public final class CommandoControlModule: Module {
  public func definition() -> ModuleDefinition {
    Name("CommandoControl")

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
      Prop("accentColor") { (view: CommandoControlView, color: UIColor?) in
        view.accentColor = color
      }
      Prop("surfaceColor") { (view: CommandoControlView, color: UIColor?) in
        view.surfaceColor = color
      }

      OnViewDidUpdateProps { (view: CommandoControlView) in
        view.propsChanged()
      }
    }
  }
}
