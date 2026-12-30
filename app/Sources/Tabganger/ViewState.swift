import SwiftUI

/// The property wrapper for the state of a view. With the newest SDK a plain `@State` is a macro whose
/// plugin comes with Xcode alone, and the app also has to build with the Command Line Tools.
typealias ViewState<Value> = SwiftUI.State<Value>
