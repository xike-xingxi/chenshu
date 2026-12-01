import UIKit
import WebKit

/// 御书 · iOS 壳
/// 前端与 Android 完全同一套（app/assets/web/），这里只负责承载 + 提供原生 HTTP。
class ViewController: UIViewController {

    var webView: WKWebView!

    override func viewDidLoad() {
        super.viewDidLoad()

        // 让网页铺满整屏（含刘海区），前端自己用 safe-area-inset 避让
        edgesForExtendedLayout = .all
        extendedLayoutIncludesOpaqueBars = true

        let config = WKWebViewConfiguration()
        config.allowsInlineMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = []

        // 注册原生桥：网页侧 webkit.messageHandlers.yushu.postMessage({method,args,cb})
        let bridge = Bridge()
        bridge.webView = nil   // 稍后设置
        config.userContentController.add(bridge, name: "yushu")

        webView = WKWebView(frame: view.bounds, configuration: config)
        webView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        webView.scrollView.bounces = false
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        // 小说站要 http
        webView.configuration.preferences.setValue(true, forKey: "allowFileAccessFromFileURLs")

        bridge.webView = webView

        view.addSubview(webView)

        // 加载本地 web 目录（folder reference，保留目录结构）
        guard let dir = Bundle.main.url(forResource: "web", withExtension: nil) else {
            print("[御书] 找不到 web 资源目录，检查是否用 folder reference 加入工程")
            return
        }
        let index = dir.appendingPathComponent("index.html")
        webView.loadFileURL(index, allowingReadAccessTo: dir)

        // 返回手势 / 返回键
        setupBackGesture()
    }

    /// 边缘右滑返回上一级（交给网页层判断）
    func setupBackGesture() {
        let edge = UIScreenEdgePanGestureRecognizer(target: self, action: #selector(onEdgePan(_:)))
        edge.edges = .left
        view.addGestureRecognizer(edge)
    }

    @objc func onEdgePan(_ g: UIScreenEdgePanGestureRecognizer) {
        if g.state == .ended {
            goBack()
        }
    }

    /// 调网页的 __onBack()，返回 true 表示网页自己处理了，否则退出
    func goBack() {
        webView.evaluateJavaScript(
            "(function(){try{return window.__onBack&&window.__onBack()?'1':'0'}catch(e){return '0'}})()"
        ) { result, _ in
            let handled = (result as? String)?.contains("1") ?? false
            if !handled {
                // 已经在根页面，退出 App（iOS 不允许程序化退出，交回系统）
                // 用最小化到后台代替
                UIApplication.shared.perform(#selector(NSXPCConnection.suspend))
            }
        }
    }

    override var prefersStatusBarHidden: Bool { return false }

    override var preferredStatusBarStyle: UIStatusBarStyle { return .lightContent }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        webView.frame = view.bounds
    }
}
