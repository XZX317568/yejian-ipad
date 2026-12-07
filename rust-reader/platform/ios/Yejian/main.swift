import Foundation
import UIKit

// Direct link-time references to `libyejian_server.a` C-ABI symbols.
// Using `@_silgen_name` guarantees the static linker pulls the Rust object
// files into the iOS executable instead of stripping them.
@_silgen_name("yejian_v6_start_server")
func yejian_v6_start_server(
    _ dataDir: UnsafePointer<CChar>?,
    _ uiDir: UnsafePointer<CChar>?,
    _ port: UInt16
) -> UnsafeMutablePointer<CChar>?

@_silgen_name("yejian_v6_stop_server")
func yejian_v6_stop_server()

@_silgen_name("yejian_v6_free_string")
func yejian_v6_free_string(_ ptr: UnsafeMutablePointer<CChar>?)

/// Starts the embedded Rust HTTP/SSE server and parses its JSON payload.
func yejianStartEmbeddedServer(
    dataDir: String,
    uiDir: String,
    port: UInt16 = 0
) -> Result<YejianServerInfo, YejianServerStartError> {
    let rawPtr: UnsafeMutablePointer<CChar>? = dataDir.withCString { cData in
        uiDir.withCString { cUi in
            yejian_v6_start_server(cData, cUi, port)
        }
    }

    guard let ptr = rawPtr else {
        return .failure(.message("Rust 核心服务返回空响应指针"))
    }
    defer {
        yejian_v6_free_string(ptr)
    }

    let jsonText = String(cString: ptr)
    guard let data = jsonText.data(using: .utf8),
          let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
        return .failure(.message("无法解析本地服务启动响应：\(jsonText)"))
    }

    let ok = object["ok"] as? Bool ?? false
    if !ok {
        let errMsg = (object["error"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        return .failure(.message(errMsg?.isEmpty == false ? errMsg! : "本地核心服务启动失败"))
    }

    let portNum: UInt16
    if let n = object["port"] as? NSNumber {
        portNum = n.uint16Value
    } else if let n = object["port"] as? Int, n > 0, n <= Int(UInt16.max) {
        portNum = UInt16(n)
    } else {
        return .failure(.message("本地核心服务未返回有效端口"))
    }

    let token = (object["token"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    let baseString = (object["base_url"] as? String ?? "http://127.0.0.1:\(portNum)")
        .trimmingCharacters(in: .whitespacesAndNewlines)
    let urlString = (object["url"] as? String ?? "\(baseString)/?token=\(token)")
        .trimmingCharacters(in: .whitespacesAndNewlines)

    guard let baseURL = URL(string: baseString),
          let entryURL = URL(string: urlString) else {
        return .failure(.message("本地核心服务返回无效访问地址：\(urlString)"))
    }

    return .success(
        YejianServerInfo(
            port: portNum,
            token: token,
            baseURL: baseURL,
            entryURL: entryURL
        )
    )
}

/// Gracefully shuts down the embedded Rust HTTP/SSE server.
func yejianStopEmbeddedServer() {
    yejian_v6_stop_server()
}

_ = UIApplicationMain(
    CommandLine.argc,
    CommandLine.unsafeArgv,
    nil,
    NSStringFromClass(YejianAppDelegate.self)
)
