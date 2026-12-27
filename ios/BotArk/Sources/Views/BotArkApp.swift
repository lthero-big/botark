import SwiftUI

@main
struct BotArkApp: App {
    @State private var store = BotArkStore()
    @Environment(\.scenePhase) private var scenePhase

    var body: some Scene {
        WindowGroup {
            RootTabView(store: store)
                .onOpenURL { url in
                    let route = BotArkDeepLinkRouter.route(url: url)
                    switch route {
                    case .legacyDesktopPair(let rawURI):
                        Task {
                            await store.pair(withUri: rawURI)
                        }
                    case .hubOAuthCallback, .messagePermalink, .rejected:
                        Task {
                            _ = await HubStore.shared.handleRoutedDeepLink(route)
                        }
                    }
                }
                #if DEBUG
                .task {
                    if let testUri = ProcessInfo.processInfo.environment["BOTARK_TEST_PAIR_URI"],
                       !testUri.isEmpty {
                        await store.pair(withUri: testUri)
                    }
                }
                #endif
                .onChange(of: scenePhase) { _, newPhase in
                    store.handleScenePhase(newPhase)
                }
        }
    }
}
