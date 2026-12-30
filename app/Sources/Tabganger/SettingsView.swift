import SwiftUI
import TabgangerCore

@MainActor
struct SettingsView: View {
    private enum Field: Hashable {
        case login, port, token, profile, folder, node
    }

    @ObservedObject var controller: AppController
    @ViewState private var portText = ""
    @ViewState private var opensAtLogin = LoginItem.isOn
    @ViewState private var problems: [Field: String] = [:]
    @ViewState private var tokenNote: String?

    var body: some View {
        Form {
            loginSection
            portSection
            tokenSection
            profileSection
            folderSection
            nodeSection
        }
        .formStyle(.grouped)
        .frame(width: 540, height: 620)
        .onAppear { portText = String(controller.settings.port) }
    }

    private var loginSection: some View {
        Section {
            Toggle("Launch at login", isOn: Binding(get: { opensAtLogin }, set: { setLogin($0) }))
                .disabled(!LoginItem.isAvailable)
            if !LoginItem.isAvailable {
                hint("This works only in the app that scripts/make-app.sh builds.")
            }
            problem(.login)
        }
    }

    private var portSection: some View {
        Section {
            HStack {
                TextField("API port", text: $portText)
                    .onSubmit { changePort() }
                Button("Change") { changePort() }
            }
            hint("Agents reach the API at \(AppInfo.apiURL(port: controller.settings.port)).")
            if let text = controller.apiProblem {
                Text(verbatim: text).foregroundColor(.red)
            }
            problem(.port)
        }
    }

    private var tokenSection: some View {
        Section {
            HStack {
                Text("API token")
                Spacer()
                Button("Regenerate token") { regenerateToken() }
            }
            if let tokenNote { hint(tokenNote) }
            problem(.token)
        }
    }

    private var profileSection: some View {
        Section {
            Picker("Default profile", selection: defaultProfile) {
                Text("None").tag("")
                ForEach(controller.supervisor.profiles) { profile in
                    Text(verbatim: profile.name).tag(profile.id)
                }
            }
            hint("Calls that name no profile use this one.")
            problem(.profile)
        }
    }

    private var folderSection: some View {
        Section {
            HStack {
                Text("Screenshot folder")
                Spacer()
                if controller.settings.captureDir != nil {
                    Button("Use the default") {
                        change(.folder) { try await controller.supervisor.setCaptureDir(nil) }
                    }
                }
                Button("Choose…") { chooseFolder() }
            }
            hint(captureFolder)
            problem(.folder)
        }
    }

    private var nodeSection: some View {
        Section {
            HStack {
                Text("Node path")
                Spacer()
                Button("Choose…") { chooseNode() }
            }
            hint(controller.settings.nodePath ?? "No Node.js was found yet.")
            hint("A new path is used at the next start.")
            problem(.node)
        }
    }

    private var captureFolder: String {
        controller.settings.captureDir ?? AppInfo.defaultCaptureFolder.path
    }

    /// An empty text stands for no profile.
    private var defaultProfile: Binding<String> {
        Binding(
            get: { controller.settings.defaultProfile ?? "" },
            set: { id in
                change(.profile) { try await controller.supervisor.setDefaultProfile(id.isEmpty ? nil : id) }
            })
    }

    private func hint(_ text: String) -> some View {
        Text(verbatim: text).font(.callout).foregroundColor(.secondary).textSelection(.enabled)
    }

    @ViewBuilder
    private func problem(_ field: Field) -> some View {
        if let text = problems[field] {
            Text(verbatim: text).foregroundColor(.red)
        }
    }

    // Changes. An error is shown next to its setting.

    private func change(_ field: Field, _ work: @escaping @MainActor () async throws -> Void) {
        problems[field] = nil
        Task { @MainActor in
            do {
                try await work()
            } catch {
                problems[field] = error.localizedDescription
            }
        }
    }

    private func setLogin(_ isOn: Bool) {
        problems[.login] = nil
        do {
            try LoginItem.set(isOn)
            if isOn, LoginItem.waitsForApproval {
                problems[.login] = "macOS waits for your approval. Open System Settings, General, Login Items and turn \(AppInfo.name) on."
            }
        } catch {
            problems[.login] = "macOS refused the change. \(error.localizedDescription)"
        }
        opensAtLogin = LoginItem.isOn
    }

    private func changePort() {
        guard let port = Int(portText.trimmingCharacters(in: .whitespaces)) else {
            problems[.port] = SettingError.portInvalid.localizedDescription
            return
        }
        change(.port) { try await controller.supervisor.changePort(port) }
    }

    private func regenerateToken() {
        tokenNote = nil
        Alerts.present {
            let isConfirmed = Alerts.confirm(
                title: "Make a new API token?",
                message: "The old token stops working at once. Every agent needs the new one. Copy it from the menu afterwards.",
                confirmButton: "Regenerate", cancelButton: "Cancel")
            guard isConfirmed else { return }
            change(.token) {
                try await controller.supervisor.regenerateToken()
                tokenNote = "The token was changed. Give the new one to your agents."
            }
        }
    }

    private func chooseFolder() {
        Alerts.present {
            guard let path = Alerts.chooseFolder(startingAt: captureFolder) else { return }
            change(.folder) { try await controller.supervisor.setCaptureDir(path) }
        }
    }

    private func chooseNode() {
        Alerts.present {
            guard let path = Alerts.chooseNode() else { return }
            change(.node) { try await controller.supervisor.chooseNode(at: path) }
        }
    }
}
