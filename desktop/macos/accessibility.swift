import AppKit
import ApplicationServices
import Foundation
import ScreenCaptureKit

struct DesktopError: Error, CustomStringConvertible {
    let description: String
    init(_ description: String) { self.description = description }
}

struct Target: Codable, Equatable {
    let path: [Int]
    let role: String
    let label: String
    let identifier: String
}

struct Request: Decodable {
    let action: String
    let pid: Int32?
    let windowTitle: String?
    let windowNumber: UInt32?
    let target: Target?
    let text: String?
}

func attribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success else { return nil }
    return value
}

func isEditable(_ element: AXUIElement, role: String) -> Bool {
    guard attribute(element, kAXSubroleAttribute) as? String != kAXSecureTextFieldSubrole else { return false }
    if role == kAXTextAreaRole || role == kAXTextFieldRole { return true }
    // Chromium exposes some contenteditable regions as AXGroup.
    guard role == kAXGroupRole else { return false }
    var names: CFArray?
    guard AXUIElementCopyAttributeNames(element, &names) == .success,
          let attributes = names as? [String],
          attributes.contains("AXPlaceholderValue"), attributes.contains("AXDOMClassList"),
          attributes.contains(kAXSelectedTextAttribute) else { return false }
    var settable = DarwinBoolean(false)
    return AXUIElementIsAttributeSettable(element, kAXValueAttribute as CFString, &settable) == .success
        && settable.boolValue
}

func describe(_ element: AXUIElement, path: [Int]) -> Target {
    let role = attribute(element, kAXRoleAttribute) as? String ?? ""
    let labelFields = role == kAXStaticTextRole
        ? [kAXValueAttribute, kAXTitleAttribute, kAXDescriptionAttribute]
        : [kAXTitleAttribute, kAXDescriptionAttribute, "AXPlaceholderValue", kAXHelpAttribute]
    let label = labelFields
        .compactMap { attribute(element, $0) as? String }.first { !$0.isEmpty }
        ?? (role == kAXGroupRole && isEditable(element, role: role) ? "Browser text editor" : "")
    return Target(path: path, role: role, label: String(label.prefix(300)),
                  identifier: String((attribute(element, kAXIdentifierAttribute) as? String ?? "").prefix(300)))
}

func children(_ element: AXUIElement) -> [AXUIElement] {
    var values: CFArray?
    guard AXUIElementCopyAttributeValues(element, kAXChildrenAttribute as CFString, 0, 80, &values) == .success else {
        return []
    }
    return values as? [AXUIElement] ?? []
}

func elementBounds(_ element: AXUIElement) -> CGRect? {
    guard let position = attribute(element, kAXPositionAttribute),
          let size = attribute(element, kAXSizeAttribute),
          CFGetTypeID(position) == AXValueGetTypeID(), CFGetTypeID(size) == AXValueGetTypeID() else {
        return nil
    }
    var point = CGPoint.zero
    var dimensions = CGSize.zero
    guard AXValueGetValue(unsafeBitCast(position, to: AXValue.self), .cgPoint, &point),
          AXValueGetValue(unsafeBitCast(size, to: AXValue.self), .cgSize, &dimensions) else { return nil }
    return CGRect(origin: point, size: dimensions)
}

func visibleEditor(_ element: AXUIElement, root: AXUIElement, window: AXUIElement) -> Bool {
    guard let bounds = elementBounds(element), let windowBounds = elementBounds(window) else { return false }
    let visible = bounds.intersection(windowBounds)
    guard !visible.isNull, visible.width > 0, visible.height > 0 else { return false }
    var hit: AXUIElement?
    guard AXUIElementCopyElementAtPosition(root, Float(visible.midX), Float(visible.midY), &hit) == .success else {
        return false
    }
    for _ in 0..<8 {
        guard let current = hit else { return false }
        if CFEqual(current, element) { return true }
        guard let parent = attribute(current, kAXParentAttribute),
              CFGetTypeID(parent) == AXUIElementGetTypeID() else { return false }
        hit = unsafeBitCast(parent, to: AXUIElement.self)
    }
    return false
}

func windowNumber(_ window: AXUIElement, pid: Int32) -> UInt32? {
    guard let bounds = elementBounds(window),
          let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements],
                                                   kCGNullWindowID) as? [[String: Any]] else {
        return nil
    }
    let matches = windows.compactMap { info -> UInt32? in
        guard info[kCGWindowOwnerPID as String] as? Int32 == pid,
              info[kCGWindowLayer as String] as? Int == 0,
              let dictionary = info[kCGWindowBounds as String] as? [String: Any],
              CGRect(dictionaryRepresentation: dictionary as CFDictionary) == bounds else { return nil }
        return info[kCGWindowNumber as String] as? UInt32
    }
    return matches.count == 1 ? matches.first : nil
}

func run() async throws -> [String: Any] {
    let args = CommandLine.arguments
    guard args.count == 3, args[2].hasPrefix("/") else {
        throw DesktopError("expected a configured bundle ID and absolute application path")
    }
    let bundle = args[1]
    let url = URL(fileURLWithPath: args[2]).resolvingSymlinksInPath().standardizedFileURL
    guard Bundle(url: url)?.bundleIdentifier == bundle else {
        throw DesktopError("configured application path and bundle ID do not match")
    }
    let request = try JSONDecoder().decode(Request.self, from: FileHandle.standardInput.readDataToEndOfFile())
    let running = NSRunningApplication.runningApplications(withBundleIdentifier: bundle).filter {
        $0.bundleURL?.resolvingSymlinksInPath().standardizedFileURL.path == url.path
    }
    if request.action == "open" {
        let config = NSWorkspace.OpenConfiguration()
        config.activates = true
        let app = try await NSWorkspace.shared.openApplication(at: url, configuration: config)
        guard app.bundleIdentifier == bundle,
              app.bundleURL?.resolvingSymlinksInPath().standardizedFileURL.path == url.path else {
            throw DesktopError("opened application identity did not match")
        }
        return ["opened": true, "pid": app.processIdentifier, "accessibilityTrusted": AXIsProcessTrusted()]
    }

    guard AXIsProcessTrusted() else {
        throw DesktopError("macOS Accessibility permission is required for the desktop tool host")
    }
    guard running.count == 1, let app = running.first else {
        throw DesktopError("expected one running instance of the configured application")
    }
    let root = AXUIElementCreateApplication(app.processIdentifier)
    AXUIElementSetMessagingTimeout(root, 1)
    if request.action == "inspect" {
        if AXUIElementSetAttributeValue(root, "AXManualAccessibility" as CFString, kCFBooleanTrue) == .success {
            // Electron publishes its renderer tree asynchronously after enabling Accessibility.
            try await Task.sleep(nanoseconds: 150_000_000)
        }
    }
    guard let rawWindow = attribute(root, kAXFocusedWindowAttribute),
          CFGetTypeID(rawWindow) == AXUIElementGetTypeID() else {
        throw DesktopError("configured application has no accessible focused window")
    }
    let window = unsafeBitCast(rawWindow, to: AXUIElement.self)
    let windowTitle = String((attribute(window, kAXTitleAttribute) as? String ?? "").prefix(300))
    let number = windowNumber(window, pid: app.processIdentifier)
    if request.action == "capture" {
        guard #available(macOS 14, *), CGPreflightScreenCaptureAccess() else {
            throw DesktopError("window capture requires macOS 14 and Screen Recording permission")
        }
        let shareable = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
        let matches = shareable.windows.filter {
            $0.owningApplication?.processID == app.processIdentifier && $0.windowID == number
        }
        guard number != nil, matches.count == 1, let matched = matches.first,
              matched.frame.width > 0, matched.frame.height > 0 else {
            throw DesktopError("could not identify a unique on-screen window for capture")
        }
        let config = SCStreamConfiguration()
        let scale = min(1, 1024 / max(matched.frame.width, matched.frame.height))
        config.width = max(1, Int(matched.frame.width * scale))
        config.height = max(1, Int(matched.frame.height * scale))
        config.showsCursor = false
        let filter = SCContentFilter(desktopIndependentWindow: matched)
        let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
        let bitmap = NSBitmapImageRep(cgImage: image)
        guard let jpeg = bitmap.representation(using: .jpeg, properties: [.compressionFactor: 0.70]),
              jpeg.count <= 1_000_000 else {
            throw DesktopError("window capture could not be encoded within the size limit")
        }
        return ["image": jpeg.base64EncodedString()]
    }
    if request.action == "inspect" {
        let actionRoles: Set<String> = [kAXButtonRole, kAXCheckBoxRole, kAXRadioButtonRole,
                                        kAXPopUpButtonRole, "AXLink"]
        var editable: [Target] = []
        var actionable: [Target] = []
        var text: [Target] = []
        var queue: [(AXUIElement, [Int])] = [(window, [])]
        var index = 0
        while index < queue.count {
            let (element, path) = queue[index]
            index += 1
            let role = attribute(element, kAXRoleAttribute) as? String ?? ""
            if editable.count < 16, isEditable(element, role: role),
               role != kAXGroupRole || visibleEditor(element, root: root, window: window) {
                editable.append(describe(element, path: path))
            } else if actionRoles.contains(role), actionable.count < 48 {
                actionable.append(describe(element, path: path))
            } else if role == kAXStaticTextRole, text.count < 24 {
                text.append(describe(element, path: path))
            }
            if path.count < 24, queue.count < 640 {
                let available = 640 - queue.count
                for (childIndex, child) in children(element).prefix(available).enumerated() {
                    queue.append((child, path + [childIndex]))
                }
            }
        }
        let controls = editable + actionable + text
        let encoded = try JSONEncoder().encode(controls)
        return ["pid": app.processIdentifier, "windowTitle": windowTitle,
                "windowNumber": number.map { $0 as Any } ?? NSNull(),
                "controls": try JSONSerialization.jsonObject(with: encoded)]
    }

    guard request.pid == app.processIdentifier, request.windowTitle == windowTitle,
          let number, request.windowNumber == number,
          NSWorkspace.shared.frontmostApplication?.processIdentifier == app.processIdentifier, let target = request.target, !target.path.isEmpty else {
        throw DesktopError("inspect the current application window again before acting")
    }
    var element = window
    for index in target.path {
        let items = children(element)
        guard items.indices.contains(index) else { throw DesktopError("control moved; inspect again") }
        element = items[index]
    }
    guard describe(element, path: target.path) == target else { throw DesktopError("control changed; inspect again") }
    guard let current = attribute(root, kAXFocusedWindowAttribute), CFEqual(current, window),
          NSWorkspace.shared.frontmostApplication?.processIdentifier == app.processIdentifier else {
        throw DesktopError("application focus changed; inspect again")
    }
    let result: AXError
    switch request.action {
    case "press":
        guard [kAXButtonRole, "AXLink", kAXCheckBoxRole, kAXRadioButtonRole, kAXPopUpButtonRole].contains(target.role) else {
            throw DesktopError("control is not a supported press target")
        }
        result = AXUIElementPerformAction(element, kAXPressAction as CFString)
    case "set_text":
        guard isEditable(element, role: target.role),
              target.role != kAXGroupRole || visibleEditor(element, root: root, window: window),
              let text = request.text, text.utf8.count <= 8000 else {
            throw DesktopError("expected editable non-secure text and at most 8000 UTF-8 bytes")
        }
        result = AXUIElementSetAttributeValue(element, kAXValueAttribute as CFString, text as CFString)
    default:
        throw DesktopError("unsupported desktop action")
    }
    guard result == .success else { throw DesktopError("macOS Accessibility action failed (\(result.rawValue))") }
    return ["applied": true]
}

do {
    let result = try await run()
    let data = try JSONSerialization.data(withJSONObject: result, options: [.sortedKeys])
    FileHandle.standardOutput.write(data)
} catch {
    FileHandle.standardError.write(Data("\(error)\n".utf8))
    exit(1)
}
