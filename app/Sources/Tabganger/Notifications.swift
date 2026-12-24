import Foundation
import TabgangerCore
import UserNotifications

/// Posts the notifications of the system. They are an extra: the windows and the menu say the same.
@MainActor
final class Notifications: NSObject, UNUserNotificationCenterDelegate {
    var onClick: ((MenuAction) -> Void)?

    /// Nil in a binary without a bundle, where the framework would end the app.
    private let center: UNUserNotificationCenter?
    /// The ones that still make sense. The user may take a while to allow notifications.
    private var current: Set<String> = []

    override init() {
        center = Bundle.main.bundleIdentifier == nil ? nil : UNUserNotificationCenter.current()
        super.init()
        center?.delegate = self
    }

    func post(_ notice: Notice) {
        guard let center else { return }
        current.insert(notice.id)
        // Asks the user the first time and answers at once after that.
        center.requestAuthorization(options: [.alert, .sound]) { @Sendable isAllowed, _ in
            guard isAllowed else { return }
            DispatchQueue.main.async {
                MainActor.assumeIsolated { self.add(notice) }
            }
        }
    }

    func withdraw(_ id: String) {
        current.remove(id)
        center?.removePendingNotificationRequests(withIdentifiers: [id])
        center?.removeDeliveredNotifications(withIdentifiers: [id])
    }

    private func add(_ notice: Notice) {
        guard current.contains(notice.id) else { return }
        let content = UNMutableNotificationContent()
        content.title = notice.title
        content.body = notice.body
        content.sound = .default
        center?.add(UNNotificationRequest(identifier: notice.id, content: content, trigger: nil)) { @Sendable error in
            if let error { NSLog("A notification was not shown: %@", error.localizedDescription) }
        }
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        let id = response.notification.request.identifier
        let isClick = response.actionIdentifier == UNNotificationDefaultActionIdentifier
        DispatchQueue.main.async {
            MainActor.assumeIsolated {
                if isClick, let action = Notice.action(forId: id) { self.onClick?(action) }
            }
        }
        completionHandler()
    }

    /// Shows the notification also while a window of the app is in front.
    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        completionHandler([.banner, .sound])
    }
}
