/**
 * AppStatusBar - 桌面应用底部状态栏（Shadow DOM 控件）
 *
 * 职责：自包含的 C 端状态栏控件，只做「展示 + 事件 + 状态方法」，
 * 不直接访问外部 DOM。侧栏面板的切换/折叠逻辑仍由 js/desktop-shell.js 负责，
 * 双方通过 composed 自定义事件与 setActive() 方法通信。
 *
 * 与旧版的对应关系（保持不变）：
 *   - data-target / data-panel / title 全部保留
 *   - 「数据集」「知识图谱」两个右侧面板入口与旧状态条一致保留
 *   - 初始 active 仍是 left / data（数据资源库）
 */
class AppStatusBar extends HTMLElement {
    constructor() {
        super();
        this.attachShadow({ mode: 'open' });
    }

    connectedCallback() {
        this.render();
        this.bindEvents();
    }

    render() {
        this.shadowRoot.innerHTML = `
            <link rel="stylesheet" href="./components/app-status-bar/app-status-bar.css">
            <div class="bar" role="status">
                <div class="group left-group">
                    <button class="tab active" type="button"
                            data-target="left" data-panel="data" title="数据资源库">
                        <svg class="tree-icon" viewBox="0 0 20 20" aria-hidden="true"
                             fill="none" stroke="currentColor" stroke-width="1.35"
                             stroke-linecap="round" stroke-linejoin="round">
                            <path d="M3.4 2.6v14.8M3.4 6.2h4.6M3.4 11.4h4.6M3.4 16.6h4.6"></path>
                            <rect class="node-root" x="8" y="3.7" width="9" height="5" rx="1"></rect>
                            <rect x="8" y="8.9" width="9" height="5" rx="1"></rect>
                            <rect x="8" y="14.1" width="9" height="4.6" rx="1"></rect>
                        </svg>
                    </button>
                </div>

                <div class="center">清华信息国家研究中心</div>

                <div class="group right-group">
                    <button class="tab" type="button"
                            data-target="right" data-panel="dataset" title="数据集">
                        <svg class="tree-icon" viewBox="0 0 20 20" aria-hidden="true"
                             fill="none" stroke="currentColor" stroke-width="1.35"
                             stroke-linecap="round" stroke-linejoin="round">
                            <path d="M2.6 6.4 10 2.7l7.4 3.7v7.2L10 17.3l-7.4-3.7V6.4z"></path>
                            <path d="M2.6 6.4 10 10l7.4-3.6M10 10v7.3"></path>
                        </svg>
                    </button>
                    <button class="tab" type="button"
                            data-target="right" data-panel="knowledge" title="知识图谱">
                        <svg class="tree-icon" viewBox="0 0 20 20" aria-hidden="true"
                             fill="none" stroke="currentColor" stroke-width="1.35"
                             stroke-linecap="round" stroke-linejoin="round">
                            <circle cx="10" cy="4.2" r="2.1"></circle>
                            <circle cx="4.2" cy="15" r="2.1"></circle>
                            <circle cx="15.8" cy="15" r="2.1"></circle>
                            <path d="M8.6 6 5.2 12.9M11.4 6l3.4 6.9M6.3 15h7.4"></path>
                        </svg>
                    </button>
                </div>
            </div>
        `;
    }

    bindEvents() {
        this.shadowRoot.querySelectorAll('.tab').forEach(tab => {
            tab.addEventListener('click', () => {
                // composed: true 让事件穿透 Shadow 边界，由 document 上的控制器接管
                this.dispatchEvent(new CustomEvent('status-tab-click', {
                    bubbles: true,
                    composed: true,
                    detail: { target: tab.dataset.target, panel: tab.dataset.panel }
                }));
            });
        });
    }

    /** 供外部查询当前激活项（用于「再次点击则折叠」判断） */
    isActive(target, panel) {
        const tab = this.shadowRoot.querySelector(
            `.tab[data-target="${target}"][data-panel="${panel}"]`
        );
        return !!tab && tab.classList.contains('active');
    }

    /** 供外部同步激活态，替代旧 updateBottomToggleButtons 的 DOM 直改 */
    setActive(target, panel) {
        this.shadowRoot.querySelectorAll('.tab').forEach(tab => {
            tab.classList.toggle(
                'active',
                tab.dataset.target === target && tab.dataset.panel === panel
            );
        });
    }
}

customElements.define('app-status-bar', AppStatusBar);
