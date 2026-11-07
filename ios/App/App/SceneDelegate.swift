import UIKit
import Capacitor

// Apps built against the iOS 27 SDK must adopt the UIScene lifecycle or UIKit
// stops them at launch (https://tangled.org/cuanto.bio/cuanto.bio/issues/115).
// URL opens (OAuth returns, deep links) and universal links now arrive here
// instead of the app delegate, so forward them to Capacitor's proxy, which
// re-posts them for the App plugin.
class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    // UIKit fills this from the scene's storyboard (Main, whose initial view
    // controller is CAPBridgeViewController; see UISceneStoryboardFile in
    // Info.plist). Capacitor's own template also builds a window and bridge in
    // code here, which would leave the storyboard's bridge view controller
    // instantiated and then thrown away.
    var window: UIWindow?

    func scene(
        _ scene: UIScene,
        willConnectTo session: UISceneSession,
        options connectionOptions: UIScene.ConnectionOptions
    ) {
        SceneDelegateProxy.shared.scene(scene, willConnectTo: session, options: connectionOptions)
    }

    func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
        SceneDelegateProxy.shared.scene(scene, openURLContexts: URLContexts)
    }

    func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
        SceneDelegateProxy.shared.scene(scene, continue: userActivity)
    }
}
