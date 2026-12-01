import Foundation
import UIKit
import WebKit

/// 沉书 · iOS 原生桥
///
/// 网页侧调用：window.webkit.messageHandlers.yushu.postMessage({method, args, cb})
/// 回调：      window.__bridge(cbId, jsonString)
///
/// 与 Android 的 Bridge.java 行为一致：
///  - fetch 带同域限速（飘天文学连打会被 Cloudflare 拦，间隔 2.6s 才稳）
///  - 手动跟随重定向（源站经常 301 到 http）
///  - 自动识别编码（utf-8 / gbk）
class Bridge: NSObject, WKScriptMessageHandler, UIImagePickerControllerDelegate, UINavigationControllerDelegate {

    weak var webView: WKWebView?

    /// 同域最小请求间隔，跟 Android 侧保持一致
    let minInterval: TimeInterval = 2.6

    private var lastHit: [String: TimeInterval] = [:]
    private let lock = NSLock()

    private let session: URLSession = {
        let c = URLSessionConfiguration.default
        c.timeoutIntervalForRequest = 30
        c.timeoutIntervalForResource = 60
        c.httpAdditionalHeaders = [
            "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 15_0 like Mac OS X) "
                + "AppleWebKit/605.1.15 (KHTML, like Gecko) Version/15.0 Mobile/15E148 Safari/604.1",
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            "Accept-Language": "zh-CN,zh;q=0.9",
        ]
        return URLSession(configuration: c)
    }()

    var pendingPickCb: String?

    // MARK: - WKScriptMessageHandler

    func userContentController(_ userContentController: WKUserContentController,
                              didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any],
              let method = body["method"] as? String,
              let cb = body["cb"] as? String else {
            return
        }
        let args = body["args"] as? [String: Any] ?? [:]

        switch method {
        case "fetch":
            let url = args["url"] as? String ?? ""
            let referer = args["referer"] as? String ?? ""
            fetch(url: url, referer: referer, cb: cb)
        case "saveBook":
            saveBook(args: args, cb: cb)
        case "loadBook":
            let id = args["bookId"] as? String ?? ""
            reply(cb, loadBook(id: id))
        case "listBooks":
            reply(cb, listBooks())
        case "deleteBook":
            deleteBook(args: args, cb: cb)
        case "exportTxt":
            exportTxt(args: args, cb: cb)
        case "pickImage":
            pickImage(cb: cb)
        case "appVersion":
            reply(cb, ["ok": true, "version": appVersion()])
        case "storageRoot":
            reply(cb, ["ok": true, "path": booksDir().path])
        default:
            reply(cb, ["ok": false, "error": "unknown method \(method)"])
        }
    }

    // MARK: - 选图（头像）

    func pickImage(cb: String) {
        pendingPickCb = cb
        let picker = UIImagePickerController()
        picker.sourceType = .photoLibrary
        picker.delegate = self
        picker.allowsEditing = true
        DispatchQueue.main.async {
            guard let root = UIApplication.shared.keyWindow?.rootViewController else {
                self.reply(cb, ["ok": false, "error": "no root vc"])
                return
            }
            root.present(picker, animated: true, completion: nil)
        }
    }

    func imagePickerController(_ picker: UIImagePickerController,
                               didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
        picker.dismiss(animated: true, completion: nil)
        let cb = pendingPickCb
        pendingPickCb = nil
        guard let cb = cb else { return }

        let img = (info[.editedImage] as? UIImage) ?? (info[.originalImage] as? UIImage)
        guard let image = img else {
            reply(cb, ["ok": false, "error": "no image"])
            return
        }
        // 头像不需要原图，缩到 512 再压 JPEG
        let side: CGFloat = 512
        let scale = min(side / image.size.width, side / image.size.height, 1.0)
        let newSize = CGSize(width: image.size.width * scale,
                             height: image.size.height * scale)
        UIGraphicsBeginImageContextWithOptions(newSize, false, 1.0)
        image.draw(in: CGRect(origin: .zero, size: newSize))
        let small = UIGraphicsGetImageFromCurrentImageContext() ?? image
        UIGraphicsEndImageContext()

        guard let data = small.jpegData(compressionQuality: 0.82) else {
            reply(cb, ["ok": false, "error": "jpeg encode failed"])
            return
        }
        reply(cb, ["ok": true,
                   "dataUri": "data:image/jpeg;base64,\(data.base64EncodedString())",
                   "bytes": data.count])
    }

    func imagePickerControllerDidCancel(_ picker: UIImagePickerController) {
        picker.dismiss(animated: true, completion: nil)
        let cb = pendingPickCb
        pendingPickCb = nil
        if let cb = cb { reply(cb, ["ok": false, "canceled": true, "error": "canceled"]) }
    }

    // MARK: - HTTP

    func fetch(url: String, referer: String, cb: String) {
        guard let host = URL(string: url)?.host else {
            reply(cb, ["ok": false, "error": "bad url", "body": ""])
            return
        }
        // 同域排队：间隔不够就延后
        let wait = throttleDelay(host: host)
        DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + wait) {
            self.performFetch(url: url, referer: referer, hops: 0) { result in
                self.reply(cb, result)
            }
        }
    }

    /// 返回需要等待的秒数，并占住这个时间片
    private func throttleDelay(host: String) -> TimeInterval {
        lock.lock()
        defer { lock.unlock() }
        let now = Date().timeIntervalSince1970
        let last = lastHit[host] ?? 0
        let gap = now - last
        let wait = gap >= minInterval ? 0 : (minInterval - gap)
        lastHit[host] = now + wait
        return wait
    }

    private func performFetch(url: String, referer: String, hops: Int,
                              done: @escaping ([String: Any]) -> Void) {
        guard hops < 5, let u = URL(string: url) else {
            done(["ok": false, "error": "too many redirects", "body": ""])
            return
        }
        var req = URLRequest(url: u)
        if !referer.isEmpty {
            req.setValue(referer, forHTTPHeaderField: "Referer")
        }

        session.dataTask(with: req) { data, response, error in
            if let error = error {
                done(["ok": false, "code": 0, "error": error.localizedDescription, "body": ""])
                return
            }
            guard let http = response as? HTTPURLResponse else {
                done(["ok": false, "code": 0, "error": "no response", "body": ""])
                return
            }
            // 手动跟重定向（URLSession 默认会跟，但跨协议 http<->https 有时丢 Referer）
            if (300..<400).contains(http.statusCode),
               let loc = http.value(forHTTPHeaderField: "Location"),
               let next = URL(string: loc, relativeTo: u)?.absoluteString {
                // 下一跳也限速
                let host = URL(string: next)?.host ?? ""
                let wait = self.throttleDelay(host: host)
                DispatchQueue.global().asyncAfter(deadline: .now() + wait) {
                    self.performFetch(url: next, referer: url, hops: hops + 1, done: done)
                }
                return
            }

            let body = self.decode(data ?? Data(), response: http)
            done([
                "ok": (200..<400).contains(http.statusCode),
                "code": http.statusCode,
                "url": url,
                "body": body,
            ])
        }.resume()
    }

    /// 编码识别：先看响应头/HTML meta，再试 utf-8、gbk
    private func decode(_ data: Data, response: HTTPURLResponse) -> String {
        var candidates: [String.Encoding] = []

        if let ct = response.value(forHTTPHeaderField: "Content-Type"),
           let range = ct.range(of: "charset=", options: .caseInsensitive) {
            let enc = ct[range.upperBound...].trimmingCharacters(in: .whitespaces)
            candidates.append(encodingFor(name: String(enc)))
        }

        // 从 HTML 头部嗅探
        let head = data.prefix(2048)
        if let headStr = String(data: head, encoding: .isoLatin1),
           let r = headStr.range(of: "charset=[\"']?([a-zA-Z0-9_-]+)", options: .regularExpression) {
            let m = String(headStr[r])
            if let eq = m.range(of: "=") {
                let name = m[eq.upperBound...].replacingOccurrences(of: "\"", with: "")
                    .replacingOccurrences(of: "'", with: "")
                candidates.append(encodingFor(name: String(name)))
            }
        }

        candidates.append(.utf8)
        candidates.append(String.Encoding(rawValue:
            CFStringConvertEncodingToNSStringEncoding(
                CFStringEncoding(CFStringEncodings.GB_18030_2000.rawValue))))

        for enc in candidates {
            if let s = String(data: data, encoding: enc) { return s }
        }
        return String(data: data, encoding: .utf8) ?? ""
    }

    private func encodingFor(name: String) -> String.Encoding {
        switch name.lowercased() {
        case "utf-8", "utf8": return .utf8
        case "gbk", "gb2312", "gb18030", "gb-2312":
            return String.Encoding(rawValue:
                CFStringConvertEncodingToNSStringEncoding(
                    CFStringEncoding(CFStringEncodings.GB_18030_2000.rawValue)))
        case "big5":
            return String.Encoding(rawValue:
                CFStringConvertEncodingToNSStringEncoding(
                    CFStringEncoding(CFStringEncodings.big5.rawValue)))
        default: return .utf8
        }
    }

    // MARK: - 本地存储

    private func booksDir() -> URL {
        let base = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
        let dir = base.appendingPathComponent("books", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    private func safeName(_ s: String) -> String {
        let bad = CharacterSet(charactersIn: "/\\:*?\"<>|")
        return s.components(separatedBy: bad).joined(separator: "_")
    }

    private func bookFile(_ id: String) -> URL {
        return booksDir().appendingPathComponent(safeName(id) + ".json")
    }

    func saveBook(args: [String: Any], cb: String) {
        let id = args["bookId"] as? String ?? "unknown"
        let json = args["json"] as? String ?? ""
        do {
            try json.write(to: bookFile(id), atomically: true, encoding: .utf8)
            reply(cb, ["ok": true])
        } catch {
            reply(cb, ["ok": false, "error": error.localizedDescription])
        }
    }

    func loadBook(id: String) -> [String: Any] {
        let f = bookFile(id)
        guard let s = try? String(contentsOf: f, encoding: .utf8) else {
            return ["ok": false, "error": "not found", "data": ""]
        }
        return ["ok": true, "data": s]
    }

    func listBooks() -> [String: Any] {
        let fm = FileManager.default
        let files = (try? fm.contentsOfDirectory(atPath: booksDir().path)) ?? []
        let ids = files.filter { $0.hasSuffix(".json") }
            .map { String($0.dropLast(5)) }
        return ["ok": true, "books": ids]
    }

    func deleteBook(args: [String: Any], cb: String) {
        let id = args["bookId"] as? String ?? ""
        try? FileManager.default.removeItem(at: bookFile(id))
        reply(cb, ["ok": true])
    }

    func exportTxt(args: [String: Any], cb: String) {
        let name = args["name"] as? String ?? "book"
        let content = args["content"] as? String ?? ""
        let dir = booksDir().deletingLastPathComponent()
            .appendingPathComponent("export", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let f = dir.appendingPathComponent(safeName(name) + ".txt")
        do {
            try content.write(to: f, atomically: true, encoding: .utf8)
            reply(cb, ["ok": true, "path": f.path])
        } catch {
            reply(cb, ["ok": false, "error": error.localizedDescription])
        }
    }

    func appVersion() -> String {
        let v = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "1.0.0"
        return v
    }

    // MARK: - 回调

    /// 把结果写回网页的 __bridge(cbId, jsonString)
    func reply(_ cb: String, _ payload: [String: Any]) {
        let json: String
        if let data = try? JSONSerialization.data(withJSONObject: payload, options: []),
           let s = String(data: data, encoding: .utf8) {
            json = s
        } else {
            json = "{\"ok\":false,\"error\":\"json encode failed\"}"
        }
        // 转义成 JS 字符串字面量
        let escaped = json
            .replacingOccurrences(of: "\\", with: "\\\\")
            .replacingOccurrences(of: "\"", with: "\\\"")
            .replacingOccurrences(of: "\n", with: "\\n")
            .replacingOccurrences(of: "\r", with: "\\r")

        let js = "window.__bridge && window.__bridge(\"\(cb)\", \"\(escaped)\")"
        DispatchQueue.main.async {
            self.webView?.evaluateJavaScript(js, completionHandler: nil)
        }
    }
}
