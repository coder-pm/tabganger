import SwiftUI
import TabgangerCore

/// Shown when Node.js is missing or too old.
@MainActor
struct NodeSetupView: View {
    @ObservedObject var controller: AppController
    @ViewState private var problem: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            if case .nodeSetup(let reason) = controller.model.window {
                Text(verbatim: reason)
            } else {
                HStack {
                    ProgressView().controlSize(.small)
                    Text("Looking for Node.js…")
                }
            }
            Link("Download it from nodejs.org", destination: AppInfo.nodeDownloadPage)
            HStack {
                Text("With Homebrew:")
                Text(verbatim: AppInfo.nodeInstallCommand)
                    .font(.system(.body, design: .monospaced))
                    .textSelection(.enabled)
                Button("Copy") { controller.copy(AppInfo.nodeInstallCommand) }
            }
            if let problem {
                Text(verbatim: problem).foregroundColor(.red)
            }
            HStack {
                Button("Choose Node…") { choose() }
                Spacer()
                Button("Check again") {
                    problem = nil
                    controller.perform(.start)
                }
                .keyboardShortcut(.defaultAction)
            }
        }
        .fixedSize(horizontal: false, vertical: true)
        .padding(20)
        .frame(width: 480)
    }

    private func choose() {
        problem = nil
        Alerts.present {
            guard let path = Alerts.chooseNode() else { return }
            Task { @MainActor in
                do {
                    try await controller.supervisor.chooseNode(at: path)
                    controller.perform(.start)
                } catch {
                    problem = error.localizedDescription
                }
            }
        }
    }
}

/// Shown while the engine downloads its browser.
@MainActor
struct DownloadView: View {
    @ObservedObject var controller: AppController

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            switch controller.model.window {
            case .download(.running(let progress)):
                Text("\(AppInfo.name) downloads the browser that your profiles open in. This happens once and again after some updates.")
                if let progress {
                    ProgressView(value: progress)
                    Text(verbatim: "\(Int(progress * 100)) %").foregroundColor(.secondary)
                } else {
                    ProgressView().progressViewStyle(.linear)
                }
            case .download(.failed(let message)):
                Text(verbatim: message)
                HStack {
                    Spacer()
                    Button("Try again") { controller.downloadBrowser() }
                        .keyboardShortcut(.defaultAction)
                }
            default:
                Text("The download has ended.")
            }
        }
        .fixedSize(horizontal: false, vertical: true)
        .padding(20)
        .frame(width: 440, height: 130, alignment: .topLeading)
    }
}
