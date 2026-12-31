document.addEventListener('DOMContentLoaded', function() {
    // 0. 用户认证和登录状态管理
    function checkLoginStatus() {
        if (window.AppConfig.isLoggedIn()) {
            const username = window.AppConfig.getUsername();
            const usernameEl = document.getElementById('username');
            const logoutBtn = document.getElementById('logoutBtn');
            
            if (usernameEl) {
                usernameEl.textContent = username || '已登录';
                usernameEl.title = `当前用户: ${username || '已登录'}`;
            }
            if (logoutBtn) {
                logoutBtn.style.display = 'inline-block';
            }
        } else {
            // 未登录，跳转到登录页
            window.location.href = '/login.html';
        }
    }

    // 登出功能
    function logout() {
        window.AppConfig.logout();
    }

    // 页面加载时检查登录状态
    checkLoginStatus();

    // 绑定登出按钮
    const logoutBtn = document.getElementById('logoutBtn');
    if (logoutBtn) {
        logoutBtn.addEventListener('click', function(e) {
            e.preventDefault();
            logout();
        });
    }

    // 初始化分割条拖动功能
    initResizers();

    // 分割条拖动功能
    function initResizers() {
        const leftResizer = document.getElementById('leftResizer');
        const rightResizer = document.getElementById('rightResizer');
        const leftSidebar = document.getElementById('leftSidebar');
        const rightSidebar = document.getElementById('rightSidebar');
        const workspace = document.getElementById('workspace');
        const mainContainer = document.querySelector('.main-container');

        if (!leftResizer || !rightResizer || !leftSidebar || !rightSidebar || !workspace) {
            console.warn('分割条或侧边栏元素未找到');
            return;
        }

        // 左侧分割条拖动
        let isLeftResizing = false;
        leftResizer.addEventListener('mousedown', function(e) {
            isLeftResizing = true;
            document.body.style.cursor = 'col-resize';
            document.body.style.userSelect = 'none';
            e.preventDefault();
        });

        // 右侧分割条拖动
        let isRightResizing = false;
        rightResizer.addEventListener('mousedown', function(e) {
            isRightResizing = true;
            document.body.style.cursor = 'col-resize';
            document.body.style.userSelect = 'none';
            e.preventDefault();
        });

        document.addEventListener('mousemove', function(e) {
            if (isLeftResizing) {
                const containerRect = mainContainer.getBoundingClientRect();
                const newLeftWidth = e.clientX - containerRect.left;
                
                // 限制最小和最大宽度
                if (newLeftWidth >= 150 && newLeftWidth <= 600) {
                    leftSidebar.style.width = newLeftWidth + 'px';
                }
            }

            if (isRightResizing) {
                const containerRect = mainContainer.getBoundingClientRect();
                const newRightWidth = containerRect.right - e.clientX;
                
                // 限制最小和最大宽度
                if (newRightWidth >= 150 && newRightWidth <= 600) {
                    rightSidebar.style.width = newRightWidth + 'px';
                }
            }
        });

        document.addEventListener('mouseup', function() {
            if (isLeftResizing || isRightResizing) {
                isLeftResizing = false;
                isRightResizing = false;
                document.body.style.cursor = '';
                document.body.style.userSelect = '';
            }
        });
    }

    // 全局变量：跟踪当前选中的数据源
    let selectedDataSource = null;

    // 数据模态切换下拉选（左侧边栏与数据源管理页面两处共用）
    function handleDataViewModeChange(selectedModality) {
        console.log('手动切换视图为:', selectedModality);
        if (window.sqlQueryState && typeof window.sqlQueryState.setMode === 'function') {
            window.sqlQueryState.setMode(selectedModality);
        }
        // 区分当前工作区展示的数据来源：SQL 查询结果 -> 本地重路由，不调用接口；
        // 左侧节点数据 -> 用新模态重新加载当前节点
        if (window.sqlQueryState && window.sqlQueryState.isResultActive()) {
            window.sqlQueryState.reroute(selectedModality);
            return;
        }
        // 临时用选中模态重新加载当前节点
        if (selectedDataSource) {
            displayNodeByModality(selectedDataSource, selectedModality);
        }
    }
    window.handleDataViewModeChange = handleDataViewModeChange;
    const modalitySwitch = document.getElementById('modalitySwitch');
    if (modalitySwitch) {
        modalitySwitch.addEventListener('change', function() {
            handleDataViewModeChange(this.value);
        });
    }
    
    // 隐藏所有组件的函数
    function hideAllComponents() {
        console.log('🔄 隐藏所有组件');

        // 隐藏所有可能的组件
        const components = [
            'registerEmbedded',
            'modelUpload',
            'modelDownload',
            'modelEdit',
            'parsingRules',
            'associationRules',
            'databaseTable',
            'dataVisualization',
            'modelDetail',
            'dataSourceList',
            'importData',
            'userManagement',
            'permissionManagement',
            'datasetHistory',
            'datasetDialog',
            'lineageForkDialog',
            'transformJob',
            'transformCompare',
            'transformManagement',
            'udfManagement',
            'sqlSnippetManagement',
            'knowledgeGraphUpload',
            'knowledgeGraphDetail',
            'knowledgeGraphList',
            'fileSystemBrowser',
            'keyValueViewer',
            'semiStructuredViewer',
            'userManual',
            'evaluationCriteria',
            'qualityAssessment',
            'sceneAnalysis'
        ];
        
        components.forEach(componentId => {
            const component = document.getElementById(componentId);
            if (component) {
                // 只调用组件的hide方法，让组件自己管理隐藏逻辑
                if (typeof component.hide === 'function') {
                    component.hide();
                    console.log(`✅ 已隐藏组件: ${componentId}`);
                } else {
                    // 如果没有hide方法，使用基本的隐藏方式
                    component.removeAttribute('show');
                    component.setAttribute('hidden', '');
                    console.log(`✅ 已隐藏组件(基本方式): ${componentId}`);
                }
            }
        });
        
        // 额外清理：移除所有可能残留的动态创建的组件
        const workspace = document.querySelector('.workspace-content');
        if (workspace) {
            // 查找所有动态创建的组件并移除
            const dynamicComponents = workspace.querySelectorAll('visual-analysis, data-visualization');
            dynamicComponents.forEach(comp => {
                console.log(`🗑️ 移除动态组件: ${comp.tagName}`);
                comp.remove();
            });
        }
    }
    
    // 初始化时隐藏所有组件
    console.log('🏁 页面加载完成，初始化组件状态');
    hideAllComponents();
    
    // 将hideAllComponents暴露到全局作用域
    window.hideAllComponents = hideAllComponents;
    
    // 全局Loading功能（引用计数：并发请求全部结束才隐藏；300ms延迟显示防快速请求闪烁；
    // 300ms延迟隐藏：串行链式请求的间隙内保持遮罩连续显示，避免"隐藏又显示"不停跳动）
    let globalLoadingCount = 0;
    let globalLoadingShowTimer = null;
    let globalLoadingHideTimer = null;
    let globalLoadingMessage = '正在加载...';

    const renderGlobalLoading = function() {
        const workspaceContent = document.querySelector('.workspace-content');
        if (!workspaceContent) {
            return;
        }

        // 确保工作区容器有相对定位
        if (getComputedStyle(workspaceContent).position === 'static') {
            workspaceContent.style.position = 'relative';
        }

        let loadingEl = workspaceContent.querySelector('.global-loading-overlay');
        if (!loadingEl) {
            loadingEl = document.createElement('div');
            loadingEl.className = 'global-loading-overlay';
            loadingEl.innerHTML = `
                <div class="global-loading-spinner">
                    <div class="global-spinner"></div>
                    <div class="global-loading-text"></div>
                </div>
            `;
            workspaceContent.appendChild(loadingEl);
        }
        const textEl = loadingEl.querySelector('.global-loading-text');
        if (textEl) {
            textEl.textContent = globalLoadingMessage;
        }
    };

    window.showGlobalLoading = function(message = '正在加载...', updateText = true) {
        globalLoadingCount++;
        // updateText=false 时保留已有文案（供请求层调用，不覆盖组件设置的具体文案）
        if (updateText || globalLoadingCount === 1) {
            globalLoadingMessage = message;
        }
        console.log('显示全局loading:', globalLoadingMessage, '计数:', globalLoadingCount);

        // 有新请求到来，取消延迟隐藏，遮罩保持连续显示
        if (globalLoadingHideTimer) {
            clearTimeout(globalLoadingHideTimer);
            globalLoadingHideTimer = null;
        }

        const workspaceContent = document.querySelector('.workspace-content');
        if (!workspaceContent) {
            return;
        }

        // 遮罩已显示则按需更新文字，否则延迟300ms渲染（期间hide会取消，避免闪烁）
        const loadingEl = workspaceContent.querySelector('.global-loading-overlay');
        if (loadingEl) {
            if (updateText) {
                const textEl = loadingEl.querySelector('.global-loading-text');
                if (textEl) {
                    textEl.textContent = globalLoadingMessage;
                }
            }
        } else if (!globalLoadingShowTimer) {
            globalLoadingShowTimer = setTimeout(function() {
                globalLoadingShowTimer = null;
                if (globalLoadingCount > 0) {
                    renderGlobalLoading();
                }
            }, 300);
        }
    };

    window.hideGlobalLoading = function() {
        globalLoadingCount = Math.max(0, globalLoadingCount - 1);
        console.log('隐藏全局loading, 计数:', globalLoadingCount);
        if (globalLoadingCount === 0) {
            // 取消未触发的延迟显示
            if (globalLoadingShowTimer) {
                clearTimeout(globalLoadingShowTimer);
                globalLoadingShowTimer = null;
            }
            // 延迟300ms再移除遮罩：若间隙内有新请求（show会取消本定时器）则无缝衔接
            if (!globalLoadingHideTimer) {
                globalLoadingHideTimer = setTimeout(function() {
                    globalLoadingHideTimer = null;
                    if (globalLoadingCount > 0) {
                        return;
                    }
                    const workspaceContent = document.querySelector('.workspace-content');
                    if (workspaceContent) {
                        const loadingEl = workspaceContent.querySelector('.global-loading-overlay');
                        if (loadingEl) {
                            loadingEl.remove();
                        }
                    }
                }, 300);
            }
        }
    };
    
    // 0. 动态加载数据源树
    // 显示全局loading
    window.showGlobalLoading('正在加载数据资源...');
    loadDataSourceTree();
    
    // 移除页面初始化Loading遮罩层
    const pageLoadingOverlay = document.getElementById('pageLoadingOverlay');
    if (pageLoadingOverlay) {
        pageLoadingOverlay.remove();
    }
    
    // 1. 明暗模式切换
    const themeToggle = document.getElementById('themeToggle');
    const html = document.documentElement;

    themeToggle.addEventListener('click', function() {
        if (html.classList.contains('light-mode')) {
            html.classList.remove('light-mode');
            html.classList.add('dark-mode');
        } else {
            html.classList.remove('dark-mode');
            html.classList.add('light-mode');
        }
    });

    // 2. 字体大小设置
    function applyFontScale(scale) {
        if (scale === undefined || scale === null) {
            return;
        }

        document.documentElement.classList.remove('font-scale-1', 'font-scale-1-15', 'font-scale-1-3', 'font-scale-1-5');

        const scaleClassMap = {
            '1': 'font-scale-1',
            '1.15': 'font-scale-1-15',
            '1.3': 'font-scale-1-3',
            '1.5': 'font-scale-1-5'
        };

        const className = scaleClassMap[scale] || 'font-scale-1';
        document.documentElement.classList.add(className);

        const username = window.MenuPermission?.currentUser?.username || window.AppConfig?.getUsername() || 'default';
        localStorage.setItem('fontScale_' + username, scale);

        document.querySelectorAll('.dropdown-menu .submenu li[data-scale]').forEach(li => {
            li.classList.remove('active');
            if (parseFloat(li.dataset.scale) === parseFloat(scale)) {
                li.classList.add('active');
            }
        });
    }

    // 页面加载时恢复保存的字体大小和主题模式
    function restoreUserSettings() {
        const username = window.MenuPermission?.currentUser?.username || window.AppConfig?.getUsername() || 'default';

        const savedFontScale = localStorage.getItem('fontScale_' + username);
        if (savedFontScale) {
            applyFontScale(savedFontScale);
        } else {
            applyFontScale(1);
        }

        const savedThemeMode = localStorage.getItem('themeMode_' + username);
        const htmlEl = document.documentElement;
        if (savedThemeMode === 'dark') {
            htmlEl.classList.add('dark-mode');
            document.querySelectorAll('#menu-light-mode, #menu-dark-mode').forEach(li => {
                li.classList.remove('active');
            });
            const darkEl = document.getElementById('menu-dark-mode');
            if (darkEl) darkEl.classList.add('active');
        } else if (savedThemeMode === 'light') {
            htmlEl.classList.add('light-mode');
            document.querySelectorAll('#menu-light-mode, #menu-dark-mode').forEach(li => {
                li.classList.remove('active');
            });
            const lightEl = document.getElementById('menu-light-mode');
            if (lightEl) lightEl.classList.add('active');
        }
    }

    window.restoreUserSettings = restoreUserSettings;

    // 2.5. 右侧数据集树形节点点击委托处理（仅处理父节点折叠/展开，叶子节点由 loadDatasetTree 中的直接绑定处理）
    const rightSidebarTree = document.getElementById('datasetTree');
    if (rightSidebarTree) {
        rightSidebarTree.addEventListener('click', function(e) {
            const node = e.target.closest('.tree-node');
            if (!node || !rightSidebarTree.contains(node)) return;
            // 不调用 stopPropagation，让直接绑定的处理器也能收到事件
        });
    }

    // 3. 顶部选项卡切换
    const topTabs = document.querySelectorAll('.nav-tabs .tab:not(.dropdown)');
    topTabs.forEach(tab => {
        tab.addEventListener('click', function(e) {
            e.stopPropagation();
            topTabs.forEach(t => t.classList.remove('active'));
            this.classList.add('active');
        });
    });

    // 4. 二级选项卡切换
    const subTabs = document.querySelectorAll('.sub-tab-bar .sub-tab');
    subTabs.forEach(tab => {
        tab.addEventListener('click', function() {
            subTabs.forEach(t => t.classList.remove('active'));
            this.classList.add('active');
        });
    });

    // 5. 下拉菜单
    const dataSourceDropdown = document.getElementById('dataSourceDropdown');
    const datasetDropdown = document.getElementById('datasetDropdown');
    const jobDropdown = document.getElementById('jobDropdown');
    const functionDropdown = document.getElementById('functionDropdown');
    const qualityDropdown = document.getElementById('qualityDropdown');
    const knowledgeGraphDropdown = document.getElementById('knowledgeGraphDropdown');
    const toolDropdown = document.getElementById('toolDropdown');
    const settingsDropdown = document.getElementById('settingsDropdown');
    const helpDropdown = document.getElementById('helpDropdown');
    const userDropdown = document.getElementById('userDropdown');

    const allDropdowns = [dataSourceDropdown, datasetDropdown, jobDropdown, functionDropdown, qualityDropdown, knowledgeGraphDropdown, toolDropdown, helpDropdown, userDropdown, settingsDropdown];

    function closeAllDropdowns(except = null) {
        allDropdowns.forEach(dropdown => {
            if (dropdown && dropdown !== except) {
                dropdown.classList.remove('active');
            }
        });
    }

    dataSourceDropdown.addEventListener('click', function(e) {
        e.stopPropagation();
        closeAllDropdowns(this);
        this.classList.toggle('active');
    });

    datasetDropdown.addEventListener('click', function(e) {
        e.stopPropagation();
        closeAllDropdowns(this);
        this.classList.toggle('active');
    });

    jobDropdown.addEventListener('click', function(e) {
        e.stopPropagation();
        closeAllDropdowns(this);
        this.classList.toggle('active');
    });

    functionDropdown.addEventListener('click', function(e) {
        e.stopPropagation();
        closeAllDropdowns(this);
        this.classList.toggle('active');
    });

    qualityDropdown.addEventListener('click', function(e) {
        e.stopPropagation();
        closeAllDropdowns(this);
        this.classList.toggle('active');
    });

    knowledgeGraphDropdown.addEventListener('click', function(e) {
        e.stopPropagation();
        closeAllDropdowns(this);
        this.classList.toggle('active');
    });

    toolDropdown.addEventListener('click', function(e) {
        e.stopPropagation();
        closeAllDropdowns(this);
        this.classList.toggle('active');
    });

    helpDropdown.addEventListener('click', function(e) {
        e.stopPropagation();
        closeAllDropdowns(this);
        this.classList.toggle('active');
    });

    userDropdown.addEventListener('click', function(e) {
        e.stopPropagation();
        closeAllDropdowns(this);
        this.classList.toggle('active');
    });

    settingsDropdown.addEventListener('click', function(e) {
        e.stopPropagation();
        closeAllDropdowns(this);
        this.classList.toggle('active');
    });

    // 绑定字体大小子菜单点击事件
    document.querySelectorAll('.dropdown-menu .submenu li[data-scale]').forEach(li => {
        li.addEventListener('click', function(e) {
            e.stopPropagation();
            e.stopImmediatePropagation(); // Prevent other event handlers from firing
            const scale = this.dataset.scale;
            applyFontScale(scale);
            closeAllDropdowns();
        });
    });

    document.addEventListener('click', function() {
        closeAllDropdowns();
    });

    const menuItems = document.querySelectorAll('.dropdown-menu li');
    menuItems.forEach(item => {
        item.addEventListener('click', function(e) {
            e.stopPropagation();

            // Skip font size submenu items - they are handled separately
            if (this.hasAttribute('data-scale')) {
                return;
            }

            // Skip submenu parents (has-submenu class) - they don't have actions
            if (this.classList.contains('has-submenu')) {
                return;
            }

            const menuId = this.id;
            console.log(`菜单项被点击: ${menuId}`);

            // 根据菜单ID获取对应的动作
            const action = getMenuAction(menuId);
            
            if (action) {
                // 根据动作类型执行相应操作
                switch (action) {
                    case 'showDataSourceList':
                        console.log('数据源管理菜单被点击');
                        showComponent('dataSourceList');
                        break;
                    case 'console.log':
                        console.log('数据源管理被点击');
                        break;
                    case 'showRegisterEmbedded':
                        console.log('注册异构数据源菜单被点击');
                        showComponent('registerEmbedded');
                        break;
                    case 'showImportData':
                        console.log('导入数据菜单被点击');
                        showComponent('importData');
                        break;
                    case 'showModelUpload':
                        console.log('上传模型文件菜单被点击');
                        showComponent('modelUpload');
                        break;
                    case 'handleDownload':
                        console.log('下载模型文件菜单被点击');
                        const selectedModel = getSelectedModel();
                        showComponent('modelDownload', selectedModel);
                        break;
                    case 'handleDeleteModel':
                        console.log('移除数据集菜单被点击');
                        const selectedModelDelete = getSelectedModel();
                        if (selectedModelDelete) {
                            showDeleteConfirmDialog(selectedModelDelete);
                        } else {
                            showWorkspaceMessage('请先选择要移除的数据集', 'warning');
                        }
                        break;
                    case 'handleEditModel':
                        console.log('编辑元模型档案菜单被点击');
                        const selectedModelEdit = getSelectedModel();
                        if (selectedModelEdit && selectedModelEdit.version) {
                            showComponent('modelEdit', selectedModelEdit);
                        } else {
                            showWorkspaceMessage('请先选择要编辑的模型版本', 'warning');
                        }
                        break;
                    case 'showDatasetCreate':
                        console.log('创建数据集菜单被点击');
                        showComponent('datasetDialog');
                        break;
                    case 'showDatasetEdit':
                        console.log('编辑数据集菜单被点击');
                        const selectedDatasetEdit = getSelectedDataset();
                        if (selectedDatasetEdit) {
                            showComponent('datasetDialog', { datasetName: selectedDatasetEdit });
                        } else {
                            showWorkspaceMessage('请先选择要编辑的数据集', 'warning');
                        }
                        break;
                    case 'handleDeleteDataset':
                        console.log('删除数据集菜单被点击');
                        const selectedDatasetDelete = getSelectedDataset();
                        if (selectedDatasetDelete) {
                            showDeleteDatasetConfirmDialog({ storagePath: selectedDatasetDelete });
                        } else {
                            showWorkspaceMessage('请先选择要删除的数据集', 'warning');
                        }
                        break;
                    case 'handleToggleDataset':
                        console.log('禁用数据集菜单被点击');
                        const selectedDatasetToggleMenu = getSelectedDatasetInfo();
                        if (selectedDatasetToggleMenu) {
                            handleToggleDataset(selectedDatasetToggleMenu);
                        } else {
                            showWorkspaceMessage('请先选择要禁用的数据集版本', 'warning');
                        }
                        break;
                    case 'showParsingRules':
                        console.log('配置解析规则菜单被点击');
                        showComponent('parsingRules');
                        break;
                    case 'showAssociationRules':
                        console.log('关联规则配置菜单被点击');
                        showComponent('associationRules');
                        break;
                    case 'showTransformOrchestrate':
                        console.log('编排Transform作业菜单被点击');
                        showComponent('transformCompare');
                        break;
                    case 'showTransformJobManagement':
                        console.log('Transform任务管理菜单被点击');
                        showComponent('transformJob');
                        break;
                    case 'showSqlSnippetManagement':
                        console.log('SQL脚本管理菜单被点击');
                        showComponent('sqlSnippetManagement');
                        break;
                    case 'showEvaluationCriteria':
                        console.log('评价准则菜单被点击');
                        showComponent('evaluationCriteria');
                        break;
                    case 'showKnowledgeGraphQuery':
                        console.log('知识图谱查询入口被点击');
                        openKnowledgeGraphQuery();
                        break;
                    case 'showKnowledgeGraphUpload':
                        console.log('知识图谱上传菜单被点击');
                        showComponent('knowledgeGraphUpload');
                        break;
                    case 'showQualityAssessment':
                        console.log('质量测评菜单被点击');
                        showComponent('qualityAssessment');
                        break;
                    case 'showSceneAnalysis':
                        console.log('数据集管理菜单被点击');
                        showComponent('sceneAnalysis');
                        break;
                    case 'showVisualAnalysis':
                        console.log('数值与曲线分析菜单被点击');
                        // 先清空工作区
                        clearWorkspace();
                        showVisualAnalysis();
                        return;
                    case 'clearWorkspace':
                        console.log('清空工作区菜单被点击');
                        clearWorkspace();
                        return;
                    case 'setLightMode':
                        console.log('明亮模式菜单被点击');
                        const htmlLight = document.documentElement;
                        htmlLight.classList.remove('dark-mode');
                        htmlLight.classList.add('light-mode');
                        const usernameLight = window.MenuPermission?.currentUser?.username || window.AppConfig?.getUsername() || 'default';
                        localStorage.setItem('themeMode_' + usernameLight, 'light');
                        document.querySelectorAll('#menu-light-mode, #menu-dark-mode').forEach(li => {
                            li.classList.remove('active');
                        });
                        const lightMenuItem = document.getElementById('menu-light-mode');
                        if (lightMenuItem) lightMenuItem.classList.add('active');
                        break;
                    case 'setDarkMode':
                        console.log('暗黑模式菜单被点击');
                        const htmlDark = document.documentElement;
                        htmlDark.classList.remove('light-mode');
                        htmlDark.classList.add('dark-mode');
                        const usernameDark = window.MenuPermission?.currentUser?.username || window.AppConfig?.getUsername() || 'default';
                        localStorage.setItem('themeMode_' + usernameDark, 'dark');
                        document.querySelectorAll('#menu-light-mode, #menu-dark-mode').forEach(li => {
                            li.classList.remove('active');
                        });
                        const darkMenuItem = document.getElementById('menu-dark-mode');
                        if (darkMenuItem) darkMenuItem.classList.add('active');
                        break;
                    case 'showUserManual':
                        console.log('用户手册菜单被点击');
                        if (typeof window.showComponent === 'function') {
                            window.showComponent('userManual');
                        } else {
                            console.error('window.showComponent函数未找到');
                        }
                        break;
                    case 'showAbout':
                        console.log('关于菜单被点击');
                        showAbout();
                        break;
                    default:
                        console.warn(`未知的菜单动作: ${action}`);
                }
            } else {
                // 处理特殊菜单项（用户管理和修改密码）
                if (menuId === 'userManagementMenuItem') {
                    console.log('用户管理菜单被点击');
                    showComponent('userManagement');
                } else if (menuId === 'permissionManagementMenuItem') {
                    console.log('权限管理菜单被点击');
                    showComponent('permissionManagement');
                } else if (menuId === 'changePasswordMenuItem') {
                    console.log('修改密码菜单被点击');
                    const changePasswordComponent = document.querySelector('change-password');
                    if (changePasswordComponent) {
                        changePasswordComponent.show();
                    }
                } else if (menuId === 'menu-transform-management') {
                    console.log('Transform管理菜单被点击');
                    showComponent('transformManagement');
                } else if (menuId === 'menu-udf-management') {
                    console.log('UDF管理菜单被点击');
                    showComponent('udfManagement');
                } else if (menuId === 'menu-sql-snippet-management') {
                    console.log('SQL脚本托管菜单被点击');
                    showComponent('sqlSnippetManagement');
                } else if (this.dataset && this.dataset.scale) {
                    applyFontScale(this.dataset.scale);
                } else {
                    console.warn(`未找到菜单ID ${menuId} 的对应动作`);
                }
            }
        });
    });

    // 获取当前选中的模型
    function getSelectedModel() {
        const rightSidebarTree = document.querySelector('.right-sidebar .tree');
        if (!rightSidebarTree) return null;
        
        const activeNode = rightSidebarTree.querySelector('.tree-node.active');
        if (!activeNode) return null;
        
        const span = activeNode.querySelector('span');
        if (!span) return null;
        
        const nodeName = span.textContent.trim();
        console.log('选中的节点名称:', nodeName);
        
        // 排除明显的路径节点
        if (nodeName === 'filesystem' || nodeName === 'models') {
            console.log('选中的是路径节点，不是有效的模型节点');
            return null;
        }
        
        // 检查是否是最后一级叶子节点（没有子节点的节点）
        const childrenContainer = activeNode.querySelector('.tree-children');
        if (!childrenContainer || childrenContainer.children.length === 0) {
            // 如果是最后一级叶子节点，获取其直接父节点的模型名称
            const parentNode = activeNode.closest('.tree-children')?.parentElement;
            const parentSpan = parentNode?.querySelector('span');
            if (parentSpan) {
                const modelName = parentSpan.textContent.trim();
                // 再次检查父节点也不是路径节点
                if (modelName !== 'filesystem' && modelName !== 'models') {
                    console.log('找到模型名称（最后一级叶子节点的父节点）:', modelName, '版本号（最后一级叶子节点）:', nodeName);
                    return {
                        name: modelName,
                        version: nodeName
                    };
                }
            }
        } else {
            // 如果是模型名称节点，检查是否有最后一级叶子节点子节点
            if (childrenContainer && childrenContainer.children.length > 0) {
                // 检查子节点是否包含最后一级叶子节点
                const childNodes = childrenContainer.querySelectorAll('.tree-node');
                let hasLeafChild = false;
                
                childNodes.forEach(childNode => {
                    const childChildrenContainer = childNode.querySelector('.tree-children');
                    if (!childChildrenContainer || childChildrenContainer.children.length === 0) {
                        hasLeafChild = true;
                    }
                });
                
                if (hasLeafChild) {
                    // 如果有最后一级叶子节点子节点，返回模型名称（表示删除所有版本，不显示版本号）
                    console.log('找到模型名称（有最后一级叶子节点子节点）:', nodeName, '将删除所有版本');
                    return {
                        name: nodeName,
                        version: null // null表示删除所有版本
                    };
                } else {
                    // 如果没有最后一级叶子节点子节点，不返回有效信息
                    console.log('找到模型名称但无最后一级叶子节点子节点:', nodeName, '不是有效的模型结构');
                    return null;
                }
            } else {
                // 如果没有子节点，不返回有效信息
                console.log('找到模型名称但无子节点:', nodeName, '不是有效的模型结构');
                return null;
            }
        }
        
        console.log('未找到有效的模型信息');
        return null;
    }

    // 获取当前选中的数据集
    function getSelectedDataset() {
        const rightSidebarTree = document.querySelector('.right-sidebar .tree');
        if (!rightSidebarTree) return null;
        
        const activeNode = rightSidebarTree.querySelector('.tree-node.active');
        if (!activeNode) return null;
        
        const span = activeNode.querySelector('.tree-node-text');
        if (!span) return null;
        
        const nodeName = span.textContent.trim();
        console.log('选中的数据集节点名称:', nodeName);
        
        // 排除路径节点
        if (nodeName === '数据集' || nodeName === 'filesystem') {
            console.log('选中的是路径节点，不是有效的数据集节点');
            return null;
        }
        
        // 获取全路径
        const fullPath = activeNode.getAttribute('data-full-path');
        console.log('选中的数据集全路径:', fullPath);
        
        // 返回全路径
        return fullPath;
    }

    function getSelectedDatasetInfo() {
        const activeNode = document.querySelector('.right-sidebar .tree-node.active[data-is-leaf="true"]');
        if (!activeNode) return null;
        const datasetNode = activeNode.parentElement?.parentElement;
        return {
            versionId: Number(activeNode.getAttribute('data-version-id')),
            datasetName: activeNode.getAttribute('data-dataset-name') || datasetNode?.querySelector(':scope > .tree-node-text')?.textContent.trim() || '',
            storagePath: activeNode.getAttribute('data-full-path'),
            versionNo: activeNode.querySelector('.tree-node-text')?.textContent.trim() || ''
        };
    }

    // 显示数据集删除确认对话框
    async function showDeleteDatasetConfirmDialog(dataset) {
        // 如果是字符串路径，包装成对象
        if (typeof dataset === 'string') {
            dataset = { storagePath: dataset };
        }

        const overlay = document.createElement('div');
        overlay.style.cssText = `
            position: fixed;
            top: 0;
            left: 0;
            right: 0;
            bottom: 0;
            background: rgba(0,0,0,0.5);
            display: flex;
            align-items: center;
            justify-content: center;
            z-index: 10000;
        `;

        const datasetName = dataset.name || dataset.datasetName || dataset.storagePath || '未命名';
        const version = dataset.versionNo || dataset.version || '-';
        
        overlay.innerHTML = `
            <div class="app-modal-box" style="
                background: white;
                border-radius: 8px;
                padding: 24px;
                min-width: 400px;
                max-width: 500px;
                box-shadow: 0 4px 12px rgba(0,0,0,0.2);
            ">
                <div style="font-size: 18px; font-weight: 600; margin-bottom: 16px; color: #1f2937;">确认删除数据集</div>
                <div style="margin-bottom: 24px; color: #595959; line-height: 1.6;">
                    确定要删除数据集 <span style="color: #ff4d4f; font-weight: 600;">${datasetName}</span> 吗？<br>
                    版本: ${version}<br><br>
                    <strong>此操作不可恢复，删除后将无法找回！</strong>
                </div>
                <div style="display: flex; justify-content: flex-end; gap: 12px;">
                    <button class="btn-cancel" style="
                        padding: 8px 16px;
                        border-radius: 4px;
                        border: none;
                        cursor: pointer;
                        font-size: 14px;
                        background: #f0f0f0;
                        color: #595959;
                    ">取消</button>
                    <button class="btn-confirm-delete" style="
                        padding: 8px 16px;
                        border-radius: 4px;
                        border: none;
                        cursor: pointer;
                        font-size: 14px;
                        background: #ff4d4f;
                        color: white;
                    ">确认删除</button>
                </div>
            </div>
        `;

        document.body.appendChild(overlay);

        const cancelBtn = overlay.querySelector('.btn-cancel');
        const confirmBtn = overlay.querySelector('.btn-confirm-delete');

        cancelBtn.addEventListener('click', () => {
            document.body.removeChild(overlay);
        });

        confirmBtn.addEventListener('click', async () => {
            confirmBtn.disabled = true;
            confirmBtn.textContent = '删除中...';

            try {
                const result = dataset.versionId
                    ? await window.AppConfig.delete('dataset', 'versionDelete', { versionId: dataset.versionId })
                    : await window.AppConfig.delete('dataset', 'delete', { path: dataset.storagePath });

                if (result.success || result.code === 200) {
                    showToast('数据集删除成功', 'success');

                    // 重新请求接口全量刷新左侧数据资源库和右侧数据集
                    if (window.loadDataSourceTree) {
                        await window.loadDataSourceTree();
                    }
                    if (window.loadDatasetTree) {
                        await window.loadDatasetTree();
                    }
                    // 如果当前详情页展示的是被删除版本，隐藏详情页
                    const datasetHistory = document.getElementById('datasetHistory');
                    if (datasetHistory && typeof datasetHistory.hide === 'function') {
                        datasetHistory.hide();
                    }
                } else {
                    throw new Error(result.message || '删除失败');
                }

            } catch (error) {
                console.error('删除数据集失败:', error);
                showToast('删除失败: ' + error.message, 'error');
            } finally {
                if (overlay.parentNode) {
                    document.body.removeChild(overlay);
                }
            }
        });

        overlay.addEventListener('click', (e) => {
            if (e.target === overlay) {
                document.body.removeChild(overlay);
            }
        });
    }

    async function handleToggleDataset(dataset) {
        if (typeof dataset === 'string') {
            dataset = { storagePath: dataset };
        }
        const versionId = dataset.versionId;
        if (!versionId) {
            showWorkspaceMessage('请先选择要禁用的数据集版本', 'warning');
            return;
        }
        // 调用详情页的禁用逻辑（带确认弹窗）
        const datasetHistory = document.getElementById('datasetHistory');
        if (datasetHistory && typeof datasetHistory.deleteCurrent === 'function') {
            if (datasetHistory.version && datasetHistory.versionIdOf(datasetHistory.version) == versionId) {
                datasetHistory.deleteCurrent();
            } else {
                showComponent('datasetHistory', {
                    versionId: versionId,
                    datasetName: dataset.datasetName,
                    storagePath: dataset.storagePath
                });
                setTimeout(() => {
                    if (datasetHistory.version && datasetHistory.versionIdOf(datasetHistory.version) == versionId) {
                        datasetHistory.deleteCurrent();
                    }
                }, 1000);
            }
        } else {
            showWorkspaceMessage('详情页未就绪', 'error');
        }
    }

    // 6. 功能按钮点击事件 - 使用ID绑定而非文本绑定
    const addBtns = document.querySelectorAll('.func-btn, .ribbon-btn');
    console.log('找到的功能按钮数量:', addBtns.length);
    
    addBtns.forEach((btn, index) => {
        const btnId = btn.id;
        console.log(`按钮 ${index}: "${btnId}"`);
        
        // 根据按钮ID获取对应的动作
        const action = getButtonAction(btnId);
        
        if (action) {
            console.log(`✅ 找到按钮 ${btnId}，绑定事件`);
            btn.addEventListener('click', function() {
                console.log(`${btnId} 按钮被点击`);
                
                // 根据动作类型执行相应操作
                switch (action) {
                    case 'showVisualAnalysis':
                        // 先清空工作区
                        clearWorkspace();
                        showVisualAnalysis();
                        break;
                    case 'showRegisterEmbedded':
                        showComponent('registerEmbedded');
                        break;
                    case 'showModelUpload':
                        showComponent('modelUpload');
                        break;
                    case 'showImportData':
                        showComponent('importData');
                        break;
                    case 'handleDownload':
                        const selectedModel = getSelectedModel();
                        if (selectedModel) {
                            showComponent('modelDownload', selectedModel);
                        } else {
                            showWorkspaceMessage('请先选择要下载的模型版本', 'warning');
                        }
                        break;
                    case 'handleDeleteModel':
                        try {
                            const selectedModel = getSelectedModel();
                            console.log('选中的模型:', selectedModel);
                            if (selectedModel) {
                                showDeleteConfirmDialog(selectedModel);
                            } else {
                                showWorkspaceMessage('请先选择要删除的数据集', 'warning');
                            }
                        } catch (error) {
                            console.error('删除按钮点击出错:', error);
                        }
                        break;
                    case 'handleRemoveDataSource':
                        handleRemoveDataSource();
                        break;
                    case 'showDataSourceList':
                        showComponent('dataSourceList');
                        break;
                    case 'handleEditModel':
                        try {
                            const selectedModel = getSelectedModel();
                            console.log('选中的模型:', selectedModel);
                            if (selectedModel && selectedModel.version) {
                                showComponent('modelEdit', selectedModel);
                            } else {
                                showWorkspaceMessage('请先选择要编辑的模型版本', 'warning');
                            }
                        } catch (error) {
                            console.error('编辑按钮点击出错:', error);
                        }
                        break;
                    case 'showDatasetCreate':
                        console.log('创建数据集按钮被点击');
                        showComponent('datasetDialog');
                        break;
                    case 'showDatasetEdit':
                        console.log('编辑数据集按钮被点击');
                        const selectedDatasetEdit = getSelectedDatasetInfo();
                        if (selectedDatasetEdit) {
                            showComponent('datasetDialog', selectedDatasetEdit);
                        } else {
                            showWorkspaceMessage('请先选择要编辑的数据集', 'warning');
                        }
                        break;
                    case 'handleDeleteDataset':
                        console.log('删除数据集按钮被点击');
                        const selectedDatasetDelete = getSelectedDatasetInfo();
                        if (selectedDatasetDelete) {
                            showDeleteDatasetConfirmDialog(selectedDatasetDelete);
                        } else {
                            showWorkspaceMessage('请先选择要删除的数据集', 'warning');
                        }
                        break;
                    case 'handleToggleDataset':
                        console.log('禁用数据集按钮被点击');
                        const selectedDatasetToggle = getSelectedDatasetInfo();
                        if (selectedDatasetToggle) {
                            handleToggleDataset(selectedDatasetToggle);
                        } else {
                            showWorkspaceMessage('请先选择要禁用的数据集版本', 'warning');
                        }
                        break;
                    case 'showParsingRules':
                        showComponent('parsingRules');
                        break;
                    case 'showAssociationRules':
                        showComponent('associationRules');
                        break;
                    case 'showTransformOrchestrate':
                        showComponent('transformCompare');
                        break;
                    case 'showTransformJobManagement':
                        showComponent('transformJob');
                        break;
                    case 'showSqlSnippetManagement':
                        showComponent('sqlSnippetManagement');
                        break;
                    case 'showTransformManagement':
                        showComponent('transformManagement');
                        break;
                    case 'showUdfManagement':
                        showComponent('udfManagement');
                        break;
                    case 'showEvaluationCriteria':
                        showComponent('evaluationCriteria');
                        break;
                    case 'showQualityAssessment':
                        showComponent('qualityAssessment');
                        break;
                    case 'showKnowledgeGraphQuery':
                        openKnowledgeGraphQuery();
                        break;
                    case 'showKnowledgeGraphUpload':
                        showComponent('knowledgeGraphUpload');
                        break;
                    default:
                        console.warn(`未知的按钮动作: ${action}`);
                }
            });
        } else {
            console.warn(`未找到按钮ID ${btnId} 的对应动作`);
        }
    });

    // 显式绑定质量评价 ribbon 按钮，避免通用绑定遗漏
    const btnEvalCriteria = document.getElementById('btn-evaluation-criteria');
    if (btnEvalCriteria) {
        btnEvalCriteria.addEventListener('click', () => {
            console.log('btn-evaluation-criteria 被点击');
            showComponent('evaluationCriteria');
        });
    }
    const btnQualityAssessmentRibbon = document.getElementById('btn-quality-assessment');
    if (btnQualityAssessmentRibbon) {
        btnQualityAssessmentRibbon.addEventListener('click', () => {
            console.log('btn-quality-assessment 被点击');
            showComponent('qualityAssessment');
        });
    }

    const btnSceneAnalysisRibbon = document.getElementById('btn-scene-analysis');
    if (btnSceneAnalysisRibbon) {
        btnSceneAnalysisRibbon.addEventListener('click', () => {
            console.log('btn-scene-analysis 被点击');
            showComponent('sceneAnalysis');
        });
    }

    // 6.5 监听 dataset-history 和 dataset-dialog 组件的事件
    const datasetHistory = document.getElementById('datasetHistory');
    const datasetDialog = document.getElementById('datasetDialog');

    if (datasetHistory) {
        // 监听编辑事件
        datasetHistory.addEventListener('edit-dataset', function(e) {
            console.log('详情页编辑按钮被点击:', e.detail);
            if (e.detail) {
                showComponent('datasetDialog', e.detail);
            }
        });

        // 监听删除事件
        datasetHistory.addEventListener('dataset-deleted', async function(e) {
            console.log('详情页删除按钮被点击，数据集已删除:', e.detail);
            // 重新请求接口全量刷新左侧数据资源库和右侧数据集
            if (window.loadDataSourceTree) {
                await window.loadDataSourceTree();
            }
            if (window.loadDatasetTree) {
                await window.loadDatasetTree();
            }
            // 隐藏详情页
            datasetHistory.hide();
        });
    }

    if (datasetDialog) {
        // 监听创建成功事件（三步向导）
        datasetDialog.addEventListener('dataset-created', async function(e) {
            console.log('数据集创建成功:', e.detail);
            const savedData = e.detail?.data || e.detail;
            // 同步刷新左侧数据资源库和右侧数据集
            if (window.loadDataSourceTree) await window.loadDataSourceTree();
            if (window.loadDatasetTree) await window.loadDatasetTree();
            const datasetHistory = document.getElementById('datasetHistory');
            const newVersionId = savedData?.id || savedData?.createTime;
            if (datasetHistory && newVersionId) {
                datasetDialog.hide();
                // 触发右侧数据集树对应版本节点的点击事件进入详情页（复用节点点击的高亮、展开与左侧树联动逻辑）
                const tree = document.getElementById('datasetTree');
                const node = tree && tree.querySelector(`.tree-node[data-version-id="${newVersionId}"]`);
                if (node) {
                    node.click();
                } else {
                    // 树中未找到时兜底直接打开详情页
                    showComponent('datasetHistory', {
                        versionId: newVersionId,
                        datasetName: savedData?.datasetName,
                        storagePath: savedData?.storagePath
                    });
                }
            }
        });
    }

    // 6.6 监听血缘路径重跑完成事件：刷新两侧树并打开新叶子版本（复用 dataset-created 的处理模式）
    const lineageForkDialog = document.getElementById('lineageForkDialog');
    if (lineageForkDialog) {
        lineageForkDialog.addEventListener('lineage-fork-completed', async function(e) {
            console.log('血缘路径重跑完成:', e.detail);
            const leaf = e.detail && e.detail.leafVersion;
            if (window.loadDataSourceTree) await window.loadDataSourceTree();
            if (window.loadDatasetTree) await window.loadDatasetTree();
            const datasetHistory = document.getElementById('datasetHistory');
            const newVersionId = leaf && (leaf.id || leaf.createTime);
            if (datasetHistory && newVersionId) {
                // 触发右侧数据集树对应版本节点点击进入详情页（旁系血缘下可看到新旧两棵版本树）
                const tree = document.getElementById('datasetTree');
                const node = tree && tree.querySelector(`.tree-node[data-version-id="${newVersionId}"]`);
                if (node) {
                    node.click();
                } else {
                    showComponent('datasetHistory', {
                        versionId: newVersionId,
                        datasetName: leaf ? leaf.datasetName : undefined,
                        storagePath: leaf ? leaf.storagePath : undefined
                    });
                }
            }
        });
    }

    // 6.7 监听知识图谱上传成功事件：刷新左右树、切换面板并点击右侧新节点打开详情页
    document.addEventListener('knowledge-graph-uploaded', async function(e) {
        const graphName = e.detail && e.detail.name;
        console.log('知识图谱上传成功:', graphName);
        // 切换到右侧知识图谱面板（先切，确保 DOM 可见）
        if (window.desktopShell && typeof window.desktopShell.switchSidebarPanel === 'function') {
            window.desktopShell.switchSidebarPanel('right', 'knowledge');
        }
        // 刷新左侧数据源树
        if (window.loadDataSourceTree) {
            try { await window.loadDataSourceTree(); } catch (ignore) {}
        }
        // 强制解锁右侧知识图谱树的 loading 状态，防止被上一次未完成的请求阻塞
        kgTreeState.loading = false;
        const filterInput = document.getElementById('knowledgeGraphTreeFilter');
        if (filterInput && graphName) filterInput.value = graphName;
        if (window.loadKnowledgeGraphTree) {
            try { await window.loadKnowledgeGraphTree(); } catch (ignore) {}
        }
        // 等 DOM 稳定后，用全局属性选择器（而非局限某个 tree 容器）找节点
        setTimeout(() => {
            if (!graphName) return;
            // 兼容图谱名含引号的情况，用 dataset 逐个比
            const treeNodes = document.querySelectorAll('.right-sidebar-panel[data-panel="knowledge"] .tree-node');
            let targetNode = null;
            for (const n of treeNodes) {
                if (n.dataset.kgName === graphName) { targetNode = n; break; }
            }
            if (targetNode) {
                targetNode.click();
            } else {
                console.warn('[kg-uploaded] 未找到节点，graphName:', graphName,
                    'DOM里的tree节点数:', treeNodes.length,
                    'filterInput值:', filterInput?.value);
                // 兜底：直接打开详情页
                if (graphName) showComponent('knowledgeGraphDetail', { name: graphName });
            }
        }, 100);
    });

    // 7. 监听内嵌页面提交事件
    const embedded = document.getElementById('registerEmbedded');
    if (embedded) {
        embedded.addEventListener('submit-success', function(e) {
            console.log('数据源注册成功:', e.detail);
            
            // 在工作区显示成功消息，但保留组件
            const workspaceContent = document.querySelector('.workspace-content');
            if (workspaceContent) {
                const successMsg = document.createElement('div');
                successMsg.style.cssText = `
                    padding: 20px;
                    background: #f0f9ff;
                    border: 1px solid #bfdbfe;
                    border-radius: 6px;
                    color: #1e40af;
                    margin: 20px;
                    text-align: center;
                `;
                successMsg.innerHTML = `
                    <h4 style="margin: 0 0 8px 0;">✅ 数据源注册成功</h4>
                    <p style="margin: 0; color: #64748b;">数据源 "${e.detail.formData.alias}" 已成功注册</p>
                `;
                
                // 在工作区开头插入成功消息，不清空整个工作区
                workspaceContent.insertBefore(successMsg, workspaceContent.firstChild);
                
                setTimeout(() => {
                    if (successMsg.parentNode) {
                        successMsg.remove();
                    }
                }, 5000);
            }
        });
    }

    // 监听模型上传成功事件
    const modelUpload = document.getElementById('modelUpload');
    if (modelUpload) {
        modelUpload.addEventListener('upload-success', function(e) {
            console.log('模型上传成功:', e.detail);
            
            // 只使用公共的toast提示，不在工作区显示HTML提示
            // 上传组件内部已经调用了showMessage，这里不需要重复显示
        });
    }

    // 监听模型下载成功事件
    const modelDownload = document.getElementById('modelDownload');
    if (modelDownload) {
        modelDownload.addEventListener('download-success', function(e) {
            console.log('模型下载成功:', e.detail);
            
            // 在工作区显示成功消息
            const workspaceContent = document.querySelector('.workspace-content');
            if (workspaceContent) {
                const successMsg = document.createElement('div');
                successMsg.style.cssText = `
                    padding: 20px;
                    background: #f0fdf4;
                    border: 1px solid #bbf7d0;
                    border-radius: 6px;
                    color: #166534;
                    margin: 20px;
                    font-size: 14px;
                `;
                successMsg.innerHTML = `
                    <strong>模型下载成功！</strong><br>
                    模型名称: ${e.detail.modelName}<br>
                    版本号: ${e.detail.modelVersion}
                `;
                
                // 在工作区开头插入成功消息，不清空整个工作区
                workspaceContent.insertBefore(successMsg, workspaceContent.firstChild);
                
                setTimeout(() => {
                    if (successMsg.parentNode) {
                        successMsg.remove();
                    }
                }, 5000);
            }
        });
    }

    // 显示删除确认对话框
    function showDeleteConfirmDialog(selectedModel) {
        // 创建对话框HTML
        const dialogHtml = `
            <div class="delete-confirm-dialog" style="
                position: fixed;
                top: 0;
                left: 0;
                width: 100%;
                height: 100%;
                background: rgba(0, 0, 0, 0.5);
                display: flex;
                align-items: center;
                justify-content: center;
                z-index: 2000;
            ">
                <div class="dialog-content" style="
                    background: white;
                    border-radius: 8px;
                    padding: 24px;
                    max-width: 400px;
                    width: 90%;
                    box-shadow: 0 4px 20px rgba(0, 0, 0, 0.15);
                ">
                    <h3 style="margin: 0 0 16px 0; font-size: 18px; color: #1f2329;">确认删除</h3>
                    <p style="margin: 0 0 24px 0; color: #646a73; line-height: 1.5;">
                        ${selectedModel.version ? 
                            `确定要删除数据集 <strong>${selectedModel.name}</strong> (版本: ${selectedModel.version}) 吗？` :
                            `确定要删除数据集 <strong>${selectedModel.name}</strong> 及其所有版本吗？`
                        }<br><br>
                        <span style="color: #f5222d;">此操作不可恢复！</span>
                    </p>
                    <div class="dialog-actions" style="display: flex; gap: 12px; justify-content: flex-end;">
                        <button class="cancel-btn" style="
                            padding: 8px 16px;
                            border: 1px solid #c9cdd4;
                            border-radius: 4px;
                            background: white;
                            color: #1f2329;
                            cursor: pointer;
                            font-size: 14px;
                        ">取消</button>
                        <button class="confirm-btn" style="
                            padding: 8px 16px;
                            border: 1px solid #f5222d;
                            border-radius: 4px;
                            background: #f5222d;
                            color: white;
                            cursor: pointer;
                            font-size: 14px;
                        ">确认删除</button>
                    </div>
                </div>
            </div>
        `;
        
        // 创建对话框元素
        const dialog = document.createElement('div');
        dialog.innerHTML = dialogHtml;
        document.body.appendChild(dialog);
        
        // 绑定事件
        const cancelBtn = dialog.querySelector('.cancel-btn');
        const confirmBtn = dialog.querySelector('.confirm-btn');
        
        const closeDialog = () => {
            document.body.removeChild(dialog);
        };
        
        cancelBtn.addEventListener('click', closeDialog);
        
        confirmBtn.addEventListener('click', () => {
            closeDialog();
            deleteModelAsset(selectedModel);
        });
        
        // 点击遮罩关闭
        dialog.addEventListener('click', (e) => {
            if (e.target === dialog) {
                closeDialog();
            }
        });
        
        // ESC键关闭
        const handleEsc = (e) => {
            if (e.key === 'Escape') {
                closeDialog();
                document.removeEventListener('keydown', handleEsc);
            }
        };
        document.addEventListener('keydown', handleEsc);
    }

    // 删除数据集
    window.deleteModelAsset = async function(selectedModel) {
        try {
            console.log('删除数据集:', selectedModel);
            
            // 构建查询参数
            const params = new URLSearchParams({
                name: selectedModel.name
            });
            
            // 如果有版本号，添加版本参数
            if (selectedModel.version) {
                params.append('version', selectedModel.version);
            }
            
            // 使用新的API配置
            const result = await window.AppConfig.delete('model', 'delete', {
                name: selectedModel.name,
                version: selectedModel.version
            });
            
            console.log('删除响应:', result);
            
            if (result.success) {
                showWorkspaceMessage(`数据集 "${selectedModel.name}" 删除成功`, 'success');
                
                // 从右侧树中移除该节点
                removeModelFromTree(selectedModel);
                
                // 清除选中状态
                const rightSidebarTree = document.querySelector('.right-sidebar .tree');
                if (rightSidebarTree) {
                    const activeNodes = rightSidebarTree.querySelectorAll('.tree-node.active');
                    activeNodes.forEach(node => node.classList.remove('active'));
                }
            } else {
                showWorkspaceMessage(result.message || '删除失败', 'error');
            }
        } catch (error) {
            console.error('删除数据集失败:', error);
            showWorkspaceMessage('删除失败，请稍后重试', 'error');
        }
    }

    // 从树中移除模型节点
    function removeModelFromTree(selectedModel) {
        const rightSidebarTree = document.querySelector('.right-sidebar .tree');
        if (!rightSidebarTree) return;
        
        const allNodes = rightSidebarTree.querySelectorAll('.tree-node');
        
        allNodes.forEach(node => {
            const span = node.querySelector('span');
            if (span) {
                const nodeName = span.textContent.trim();
                
                // 如果匹配要删除的模型名称，删除整个模型（包括所有版本）
                if (nodeName === selectedModel.name) {
                    node.remove();
                }
                // 如果只匹配版本号，只删除该版本节点
                else if (selectedModel.version && nodeName === selectedModel.version) {
                    node.remove();
                }
            }
        });
    }

    // 其他功能函数...

    // 删除数据源的处理函数
    function handleRemoveDataSource() {
        if (!selectedDataSource) {
            showWorkspaceMessage('请先选择要删除的数据源', 'warning');
            return;
        }

        // 获取最父级数据源名称
        const parentDataSource = getParentDataSource(selectedDataSource);
        
        showConfirmDialog(
            `确定要删除数据源 "${parentDataSource}" 吗？`,
            '删除后无法恢复，请谨慎操作。',
            () => {
                removeDataSource(parentDataSource);
            }
        );
    }

    // 获取最父级数据源名称（仅限左侧数据资源库）
    function getParentDataSource(selectedNode) {
        const leftSidebarTree = document.querySelector('.left-sidebar .tree');
        if (!leftSidebarTree) return selectedNode;
        
        const activeNode = leftSidebarTree.querySelector('.tree-node.active');
        if (!activeNode) return selectedNode;
        
        // 向上遍历找到最顶层的父节点
        let parentNode = activeNode;
        while (parentNode.parentElement && parentNode.parentElement.classList.contains('tree-children')) {
            parentNode = parentNode.parentElement.parentElement;
        }
        
        const parentText = parentNode.querySelector('span')?.textContent?.trim();
        return parentText || selectedNode;
    }

    // 显示确认对话框
    function showConfirmDialog(title, message, onConfirm) {
        // 移除已存在的对话框
        const existingDialog = document.querySelector('.confirm-dialog-overlay');
        if (existingDialog) {
            existingDialog.remove();
        }

        const overlay = document.createElement('div');
        overlay.className = 'confirm-dialog-overlay';
        overlay.style.cssText = `
            position: fixed;
            top: 0;
            left: 0;
            width: 100%;
            height: 100%;
            background: rgba(0, 0, 0, 0.5);
            display: flex;
            align-items: center;
            justify-content: center;
            z-index: 10000;
            opacity: 0;
            transition: opacity 0.3s ease;
        `;

        const dialog = document.createElement('div');
        dialog.className = 'confirm-dialog app-modal-box';
        dialog.style.cssText = `
            background: white;
            border-radius: 8px;
            padding: 24px;
            max-width: 400px;
            width: 90%;
            box-shadow: 0 8px 32px rgba(0, 0, 0, 0.3);
            transform: scale(0.9);
            transition: transform 0.3s ease;
        `;

        dialog.innerHTML = `
            <h3 style="margin: 0 0 12px 0; font-size: 18px; font-weight: 600; color: #1f2329;">${title}</h3>
            <p style="margin: 0 0 24px 0; color: #646a73; line-height: 1.5;">${message}</p>
            <div style="display: flex; justify-content: flex-end; gap: 12px;">
                <button class="confirm-btn cancel" style="
                    padding: 8px 16px;
                    border: 1px solid #c9cdd4;
                    border-radius: 4px;
                    background: white;
                    color: #1f2329;
                    cursor: pointer;
                    font-size: 14px;
                    transition: all 0.2s;
                ">取消</button>
                <button class="confirm-btn confirm" style="
                    padding: 8px 16px;
                    border: 1px solid #f53f3f;
                    border-radius: 4px;
                    background: #f53f3f;
                    color: white;
                    cursor: pointer;
                    font-size: 14px;
                    transition: all 0.2s;
                ">确认删除</button>
            </div>
        `;

        overlay.appendChild(dialog);
        document.body.appendChild(overlay);

        // 动画显示
        setTimeout(() => {
            overlay.style.opacity = '1';
            dialog.style.transform = 'scale(1)';
        }, 10);

        // 绑定事件
        const cancelBtn = dialog.querySelector('.cancel');
        const confirmBtn = dialog.querySelector('.confirm');

        cancelBtn.addEventListener('click', () => {
            closeDialog();
        });

        confirmBtn.addEventListener('click', () => {
            closeDialog();
            onConfirm();
        });

        // 点击遮罩关闭
        overlay.addEventListener('click', (e) => {
            if (e.target === overlay) {
                closeDialog();
            }
        });

        // ESC键关闭
        const escHandler = (e) => {
            if (e.key === 'Escape') {
                closeDialog();
                document.removeEventListener('keydown', escHandler);
            }
        };
        document.addEventListener('keydown', escHandler);

        function closeDialog() {
            overlay.style.opacity = '0';
            dialog.style.transform = 'scale(0.9)';
            setTimeout(() => {
                if (overlay.parentNode) {
                    overlay.remove();
                }
            }, 300);
        }
    }

    // 暴露通用确认弹窗到全局，供各组件使用
    window.showConfirmDialog = showConfirmDialog;

    // 删除数据源的API调用
    async function removeDataSource(alias) {
        try {
            console.log('开始删除数据源:', alias);
            
            // 获取当前选中的数据源节点信息
            const leftSidebarTree = document.querySelector('.left-sidebar .tree');
            const activeNode = leftSidebarTree?.querySelector('.tree-node.active');
            
            if (!activeNode) {
                showWorkspaceMessage('请先选择要删除的数据源', 'warning');
                return;
            }
            
            // 构建请求体数据
            const dataSourceInfo = {
                id: activeNode.dataset.id || 0,
                ip: activeNode.dataset.ip || '',
                port: parseInt(activeNode.dataset.port) || 0,
                type: parseInt(activeNode.dataset.type) || 0,
                schemaPrefix: null,
                dataPrefix: null
            };
            
            console.log('发送删除请求:', dataSourceInfo);
            
            // 使用新的API配置 - 后端接口是POST，需要传JSON body
            const result = await window.AppConfig.post('datasource', 'remove', dataSourceInfo);
            
            console.log('删除响应:', result);

            if (result.success) {
                showWorkspaceMessage(`数据源 "${alias}" 删除成功`, 'success');
                // 重新加载数据源树
                loadDataSourceTree();
                // 清除选中状态
                selectedDataSource = null;
                if (leftSidebarTree) {
                    leftSidebarTree.querySelectorAll('.tree-node.active').forEach(node => node.classList.remove('active'));
                }
            } else {
                showWorkspaceMessage(result.message || '删除失败', 'error');
            }
        } catch (error) {
            console.error('删除数据源失败:', error);
            showWorkspaceMessage('删除失败，请稍后重试', 'error');
        }
    }

    // 在工作区显示消息提示
    function showWorkspaceMessage(message, type = 'info') {
        if (window.CommonUtils && window.CommonUtils.showToast) {
            // 使用统一的 showToast
            window.CommonUtils.showToast(message, type);
        } else {
            // 回退实现
            console.warn(`[${type}] ${message}`);
        }
    }

    // 全局变量存储选中的测点
window.selectedDataPoints = new Set();

// 清空工作区
    function clearWorkspace() {
        console.log('🧹 清空工作区');
        
        // 隐藏所有可能显示的组件
        hideAllComponents();
        
        // 清除选中的测点
        if (window.selectedDataPoints) {
            window.selectedDataPoints.clear();
        }
        
        // 不清除导航树选中状态，只重置工作区相关的数据源
        // selectedDataSource = null; // 注释掉，保留数据源选择
        
        console.log('✅ 工作区已清空');
    }

// 显示数值与曲线分析
function showVisualAnalysis() {
    console.log('🚀 showVisualAnalysis() 函数被调用');
    
    // 创建并添加visual-analysis组件
    const visualAnalysis = document.createElement('visual-analysis');
    console.log('创建visual-analysis组件:', visualAnalysis);
    
    const workspace = document.querySelector('.workspace-content');
    if (workspace) {
        workspace.appendChild(visualAnalysis);
        console.log('组件已添加到工作区');
    } else {
        console.error('❌ 未找到工作区元素');
        return;
    }
    
    // 显示组件
    setTimeout(() => {
        console.log('调用visual-analysis.show()');
        visualAnalysis.show();
    }, 100);
    
    // 添加关闭事件监听
    visualAnalysis.addEventListener('close', () => {
        workspace.removeChild(visualAnalysis);
    });
    
    // 滚动到工作区
    workspace.scrollIntoView({ behavior: 'smooth' });
}

// 显示数据可视化
    function showDataVisualization(dataSource) {
        console.log('显示数据可视化:', dataSource);

        // 获取或创建数据可视化组件
        let dataViz = document.getElementById('dataVisualization');
        let isFirstLoad = false;

        // 检查当前显示的组件是否是 data-visualization
        const currentActiveComponent = document.querySelector('.workspace-content > [show]:not([hidden])');
        const isCurrentDataViz = currentActiveComponent && currentActiveComponent.id === 'dataVisualization';
        console.log('当前活动组件:', currentActiveComponent?.id, '是否为data-visualization:', isCurrentDataViz);
        
        if (!dataViz) {
            // 先清空工作区
            clearWorkspace();

            dataViz = document.createElement('data-visualization');
            dataViz.id = 'dataVisualization';
            const workspaceContent = document.querySelector('.workspace-content');
            if (workspaceContent) {
                workspaceContent.appendChild(dataViz);
                console.log('创建了新的数据可视化组件');
                isFirstLoad = true;
                console.log('🚀 第一次加载，isFirstLoad设置为:', isFirstLoad);
            } else {
                console.error('找不到workspace-content容器');
                return;
            }
        } else {
            console.log('使用现有的数据可视化组件');
            // 只有从其他组件切换过来时才清空工作区
            if (!isCurrentDataViz) {
                clearWorkspace();
                console.log('从其他组件切换，清空工作区');
            } else {
                console.log('在data-visualization组件内切换，不清空工作区');
            }
            // 隐藏databaseTable组件
            const databaseTable = document.getElementById('databaseTable');
            if (databaseTable) {
                if (typeof databaseTable.hide === 'function') {
                    databaseTable.hide();
                } else {
                    databaseTable.removeAttribute('show');
                    databaseTable.setAttribute('hidden', '');
                }
                console.log('✅ 已隐藏databaseTable组件');
            }
            // 检查是否是清空工作区后的第一次操作（没有选中的测点）
            if (window.selectedDataPoints.size === 0) {
                console.log('🎯 检测到清空工作区后的第一次操作，设置为首次加载');
                isFirstLoad = true;
            }
            console.log('🔄 后续切换，isFirstLoad保持为:', isFirstLoad);
        }
        
        // 只有真正的测点才添加到已选测点列表
        console.log('检查节点是否为测点:', dataSource);
        const isDataPoint = isActualDataPoint(dataSource);
        console.log('是否为测点:', isDataPoint);
        
        if (isDataPoint) {
            // 直接替换为当前点击的测点，不累积
            window.selectedDataPoints.clear();
            window.selectedDataPoints.add(dataSource);
            console.log('设置当前测点:', dataSource);
            // 每次切换测点都重新设置筛选条件
            isFirstLoad = true;
        } else {
            console.log('跳过非测点节点:', dataSource);
        }
        
        console.log('准备显示可视化组件，当前选中的测点:', Array.from(window.selectedDataPoints));
        
        // 如果组件已存在，同步其选中的测点
        if (dataViz.selectedPoints) {
            dataViz.selectedPoints = new Set(window.selectedDataPoints);
        }
        
        // 先显示组件，等待组件完全加载后再调用查询接口
        setTimeout(() => {
            const keepQueryConditions = !isFirstLoad;
            console.log('调用dataViz.show()，参数详情:');
            console.log('  - isFirstLoad:', isFirstLoad);
            console.log('  - keepQueryConditions:', keepQueryConditions);
            console.log('  - dataSource:', dataSource);
            console.log('  - selectedPoints:', Array.from(window.selectedDataPoints));
            
            // 检查组件是否已完全加载
            if (typeof dataViz.show === 'function') {
                dataViz.show(dataSource, Array.from(window.selectedDataPoints), null, keepQueryConditions);
            } else {
                console.error('dataViz.show 方法不存在，组件可能未完全加载');
                // 等待更长时间后重试
                setTimeout(() => {
                    if (typeof dataViz.show === 'function') {
                        dataViz.show(dataSource, Array.from(window.selectedDataPoints), null, keepQueryConditions);
                    } else {
                        console.error('重试后仍然无法找到 dataViz.show 方法');
                    }
                }, 500);
            }
            // 不在这里调用queryAndDisplayData，让组件自己处理数据加载
        }, 200); // 增加等待时间到200ms
    }

    // 查询并显示数据
    async function queryAndDisplayData(currentPath, selectedPoints, dataViz) {
        try {
            console.log('开始查询数据，当前路径:', currentPath, '选中测点:', selectedPoints);
            
            // 显示全局loading
            window.showGlobalLoading('正在查询数据...');
            
            // 从data-visualization组件中获取筛选参数
            let startTime = null;
            let endTime = null;
            let aggregateType = null;
            let precision = null;
            let timePrecision = 7; // 默认毫秒
            
            const startTimeInput = dataViz.shadowRoot.getElementById('startTime');
            const endTimeInput = dataViz.shadowRoot.getElementById('endTime');
            const aggregationSelect = dataViz.shadowRoot.getElementById('aggregationFunction');
            const precisionInput = dataViz.shadowRoot.getElementById('precision');
            const timePrecisionSelect = dataViz.shadowRoot.getElementById('timePrecision');
            
            // 处理时间参数
            if (startTimeInput && startTimeInput.value) {
                startTime = new Date(startTimeInput.value).getTime();
            }
            if (endTimeInput && endTimeInput.value) {
                endTime = new Date(endTimeInput.value).getTime();
            }
            
            // 如果没有设置时间，但有快速选择的时间，使用快速选择的时间
            if (startTime === null && endTime === null) {
                const activeQuickBtn = dataViz.shadowRoot.querySelector('.quick-time-btn.active');
                if (activeQuickBtn) {
                    const range = activeQuickBtn.dataset.range;
                    const endTimeDate = new Date();
                    const startTimeDate = new Date();
                    
                    switch (range) {
                        case '1h':
                            startTimeDate.setHours(startTimeDate.getHours() - 1);
                            break;
                        case '6h':
                            startTimeDate.setHours(startTimeDate.getHours() - 6);
                            break;
                        case '24h':
                            startTimeDate.setHours(startTimeDate.getHours() - 24);
                            break;
                        case '7d':
                            startTimeDate.setDate(startTimeDate.getDate() - 7);
                            break;
                    }
                    
                    startTime = startTimeDate.getTime();
                    endTime = endTimeDate.getTime();
                }
            }
            
            // 处理聚合函数参数
            if (aggregationSelect && aggregationSelect.value) {
                aggregateType = parseInt(aggregationSelect.value);
            }
            
            // 处理时间间隔参数
            if (precisionInput && precisionInput.value) {
                precision = parseInt(precisionInput.value);
            }
            
            // 处理时间单位参数
            if (timePrecisionSelect && timePrecisionSelect.value) {
                timePrecision = parseInt(timePrecisionSelect.value);
            }
            
            // 构建请求体
            const requestBody = {
                paths: selectedPoints,
                startTime: startTime,
                endTime: endTime,
                aggregateType: aggregateType,
                timePrecision: timePrecision
            };
            
            // 只有当precision不为null时才添加precision参数
            if (precision !== null) {
                requestBody.precision = precision;
            }
            
            console.log('从筛选框获取的查询参数:', requestBody);
            
            // 使用新的API配置
            const result = await window.AppConfig.post('data', 'query', requestBody);
            
            if (result.success && result.data) {
                console.log('数据查询成功:', result.data);
                
                // 显示数据可视化组件，传递查询结果
                dataViz.show(currentPath, selectedPoints, result.data);
            } else if (result.success && (!result.data || !result.data.records || result.data.records.length === 0)) {
                // 接口成功但没有数据
                console.log('查询成功但没有数据');
                dataViz.show(currentPath, selectedPoints, null);
            } else {
                // 接口返回错误
                console.error('数据查询失败:', result.message);
                dataViz.showError('数据查询失败: ' + (result.message || '未知错误'));
            }
        } catch (error) {
            console.error('查询数据时发生错误:', error);
            dataViz.showError('网络错误，无法查询数据');
        } finally {
            // 隐藏全局loading
            window.hideGlobalLoading();
        }
    }

// 通用显示组件函数
    function showComponent(componentId, ...args) {
        console.log(`显示组件: ${componentId}`, args);

        // 工作区即将展示非 SQL 内容（左侧节点/菜单组件），清除 SQL 结果状态，
        // 使“数据视图”下拉切换回退到节点加载逻辑
        if (window.sqlQueryState) {
            window.sqlQueryState.clear();
        }

        // 弹窗组件不需要清空工作区，但需要隐藏其他弹窗
        const modalComponents = ['registerEmbedded', 'importData', 'modelUpload', 'modelDownload', 'modelEdit', 'datasetDialog', 'knowledgeGraphUpload'];
        if (modalComponents.includes(componentId)) {
            // 隐藏其他弹窗组件
            modalComponents.forEach(modalId => {
                if (modalId !== componentId) {
                    const modal = document.getElementById(modalId);
                    if (modal && typeof modal.hide === 'function') {
                        modal.hide();
                    }
                }
            });
        } else {
            // 先清空工作区
            clearWorkspace();
        }

        console.log(`🔍 尝试获取组件: ${componentId}`);
        const component = document.getElementById(componentId);
        console.log(`🔍 获取到的组件:`, component);
        console.log(`🔍 组件类型:`, component ? component.constructor.name : 'null');
        console.log(`🔍 组件是否有show方法:`, component ? typeof component.show : 'null');

        if (component && typeof component.show === 'function') {
            component.show(...args);
            console.log(`✅ 组件 ${componentId} 已显示`);
        } else {
            console.error(`❌ 未找到组件或show方法: ${componentId}`);
            console.error(`❌ 详细信息:`, {
                componentId,
                componentExists: !!component,
                componentType: component ? component.constructor.name : 'null',
                hasShowMethod: component ? typeof component.show : 'null',
                allElements: document.querySelectorAll('model-upload'),
                allCustomElements: window.customElements ? Array.from(window.customElements) : 'customElements not available'
            });
        }
    }

    // 将showComponent暴露到全局作用域
    window.showComponent = showComponent;

    function showDatabaseTable(tableName) {
        showComponent('databaseTable', tableName);
    }

    function showFileSystemBrowser(path) {
        showComponent('fileSystemBrowser', path);
    }

    function showKeyValueViewer(path) {
        const viewer = document.querySelector('key-value-viewer');
        // 检查是否为通配符路径（hash结构）
        if (path.includes('*')) {
            // hash结构：设置通配符路径并显示组件
            viewer.setWildcardPath(path);
            showComponent('keyValueViewer');
        } else {
            // 普通路径：传递path给showComponent
            showComponent('keyValueViewer', path);
        }
    }

    function showSemiStructuredViewer(path) {
        showComponent('semiStructuredViewer', path);
    }

    // 从树中获取所有可用的测点
    function getAvailablePointsFromTree() {
        const points = [];
        const leftSidebarTree = document.querySelector('.left-sidebar .tree');
        if (!leftSidebarTree) return points;
        
        // 获取当前选中的数据源节点
        const activeDataSourceNode = leftSidebarTree.querySelector('.tree-node.active');
        if (!activeDataSourceNode) {
            console.log('没有选中的数据源');
            return points;
        }
        
        // 只在当前选中的数据源节点内查找测点
        const dataSourceChildren = activeDataSourceNode.querySelectorAll('.tree-node');
        dataSourceChildren.forEach(node => {
            const hasChildren = node.querySelector('.tree-children');
            const nodeText = node.querySelector('span')?.textContent?.trim();
            
            // 只添加最后一级节点且是真正的测点
            if (!hasChildren && isActualDataPoint(nodeText)) {
                points.push(nodeText);
                console.log('添加测点:', nodeText);
            } else {
                console.log('跳过节点:', {
                    nodeText,
                    hasChildren: !!hasChildren,
                    isDataPoint: isActualDataPoint(nodeText)
                });
            }
        });
        
        console.log('从当前选中数据源获取到的测点:', points);
        return points;
    }
    
    // 判断节点是否为真正的测点
    function isActualDataPoint(nodeText) {
        console.log('isActualDataPoint 检查:', nodeText);
        
        if (!nodeText) {
            console.log('-> 空字符串，返回 false');
            return false;
        }
        
        // 排除IP:port格式的数据源节点
        if (nodeText.includes(':')) {
            console.log('-> 包含冒号，返回 false');
            return false;
        }
        
        // 排除emoji图标（这些是数据源父节点的图标）
        const emojis = ['🔌', '📊', '📈', '📁', '🗄', '🍃', '⚡'];
        if (emojis.includes(nodeText)) {
            console.log('-> 是emoji图标，返回 false');
            return false;
        }
        
        // 排除常见的父节点名称
        const parentNodes = ['root', 'car', 'database', 'table', 'schema'];
        if (parentNodes.includes(nodeText.toLowerCase())) {
            console.log('-> 是父节点名称，返回 false');
            return false;
        }
        
        // 排除空字符串和纯数字
        if (!nodeText.trim() || /^\d+$/.test(nodeText.trim())) {
            console.log('-> 是空字符串或纯数字，返回 false');
            return false;
        }
        
        console.log('-> 通过所有检查，返回 true');
        return true;
    }
    
    // 判断节点是否为数据源父节点（有data-type属性的节点）
    function isDataSourceParentNode(node) {
        return node.hasAttribute('data-type') || 
               node.parentElement?.hasAttribute('data-type') ||
               node.closest('[data-type]') !== null;
    }

    // 根据数据源获取模拟测点数据
    function getMockPointsForDataSource(dataSource) {
        const pointMap = {
            'X022-CQ-1': ['speed', 'rpm', 'temperature', 'pressure'],
            'X022-CQ-2': ['voltage', 'current', 'power', 'frequency'],
            'X022-CQ-4': ['position_x', 'position_y', 'velocity', 'acceleration'],
            'table1': ['flow_rate', 'level', 'density', 'viscosity'],
            's1': ['speed', 'fuel_consumption', 'engine_temp', 'tire_pressure'],
            'g1': ['longitude', 'latitude', 'altitude', 'heading'],
            'root': ['humidity', 'air_pressure', 'wind_speed', 'temperature'],
            'car': ['throttle', 'brake', 'steering', 'gear'],
            'pg_meta': ['connections', 'query_time', 'cache_hit_rate', 'cpu_usage'],
            'influx_local': ['write_rate', 'read_rate', 'disk_usage', 'memory_usage']
        };
        
        // 如果是s1或g1，返回它们自己作为测点
        if (dataSource === 's1') {
            return ['s1_speed', 's1_temp', 's1_pressure', 's1_flow'];
        }
        if (dataSource === 'g1') {
            return ['g1_x', 'g1_y', 'g1_z', 'g1_angle'];
        }
        
        return pointMap[dataSource] || ['value1', 'value2', 'value3'];
    }
    
    // 动态加载数据源树
    async function loadDataSourceTree() {
        try {
            // 同时显示右侧loading
            const rightSidebarTree = document.getElementById('datasetTree');
            if (rightSidebarTree && rightSidebarTree.children.length === 0) {
                rightSidebarTree.innerHTML = '<div class="loading-placeholder">正在同步数据集...</div>';
            }
            
            // 使用新的API配置
            const result = await window.AppConfig.get('datasource', 'tree');
            
            if (result.success && result.data) {
                renderDataSourceTree(result.data);
                loadDatasetTree();
                loadKnowledgeGraphTree();
            } else {
                console.error('加载数据源树失败:', result.message);
                document.getElementById('dataSourceTree').innerHTML = '<div class="error-placeholder">加载数据源失败</div>';
                const datasetTree = document.getElementById('datasetTree');
                if (datasetTree) {
                    datasetTree.innerHTML = '<div class="error-placeholder">加载数据集失败</div>';
                }
            }
        } catch (error) {
            console.error('加载数据源树异常:', error);
            document.getElementById('dataSourceTree').innerHTML = '<div class="error-placeholder">网络错误，无法加载数据源</div>';
            const datasetTree = document.getElementById('datasetTree');
            if (datasetTree) {
                datasetTree.innerHTML = '<div class="error-placeholder">网络错误，无法加载数据集</div>';
            }
        } finally {
            // 隐藏全局loading
            window.hideGlobalLoading();
        }
    }
    
    // 将字符串数组或对象数组转换为树结构
    function buildTreeFromStringArray(data) {
        const tree = {};
        
        // 判断数据格式：如果是对象数组，使用path和dataType字段；如果是字符串数组，使用字符串本身
        data.forEach(item => {
            const path = typeof item === 'string' ? item : item.path;
            const dataType = typeof item === 'string' ? null : item.dataType;
            const dataModality = typeof item === 'string' ? null : item.dataModality;
            
            const parts = path.split('.');
            let current = tree;
            
            parts.forEach((part, index) => {
                if (!current[part]) {
                    current[part] = {
                        name: part,
                        children: {},
                        fullPath: parts.slice(0, index + 1).join('.'),
                        isLeaf: index === parts.length - 1,
                        dataType: index === parts.length - 1 ? dataType : null,
                        dataModality: null
                    };
                }
                if (dataModality) {
                    current[part].dataModality = dataModality;
                }
                current = current[part].children;
            });
        });
        
        return tree;
    }
    
    // 渲染树节点HTML（分批）：根层与每层子节点超过 TREE_CHILD_BATCH 时只渲染一批，
    // 其余通过"显示更多"节点增量追加，避免大数据量下一次渲染全部节点
    const TREE_CHILD_BATCH = 100;
    const treeChildShown = new Map();   // 节点 fullPath -> 已渲染子节点数
    let lastDataSourcePayload = null;

    function treeMoreNodeHtml(path, next, remain) {
        return `<div class="tree-more-node" data-more-path="${path}" data-more-next="${next}" style="padding:4px 8px;font-size:12px;color:#2563eb;cursor:pointer;">\u25b8 显示更多（剩余 ${remain}）</div>`;
    }

    function renderTreeNodeHtml(node, level) {
        const hasChildren = Object.keys(node.children || {}).length > 0;
        const expandedClass = level < 2 ? 'expanded' : '';
        const nodeClass = `tree-node ${expandedClass}`;

        let iconHtml = '';
        if (hasChildren) {
            if (level === 0 && node.dataModality === 'relational') {
                iconHtml = `<span class="tree-icon folder-icon">🗄️</span>`;
            } else if (level === 0 && node.dataModality === 'file_system') {
                iconHtml = `<span class="tree-icon folder-icon">📁</span>`;
            } else if (level === 0 && node.dataModality === 'semi_structured') {
                iconHtml = `<span class="tree-icon folder-icon">🍃</span>`;
            } else if (level === 0 && node.dataModality === 'key_value') {
                iconHtml = `<span class="tree-icon folder-icon">⚡</span>`;
            } else if (level === 0 && node.dataModality === 'time_series') {
                iconHtml = `<span class="tree-icon folder-icon">📈</span>`;
            } else if (level === 0) {
                iconHtml = `<span class="tree-icon folder-icon"></span>`;
            } else {
                iconHtml = `<span class="tree-icon ">📂</span>`;
            }
        } else {
            const dataTypeIcons = { 0: '🔘', 1: '📈', 2: '📈', 3: '📈', 4: '📈', 5: '💾' };
            const icon = dataTypeIcons[node.dataType] || '📈';
            iconHtml = `<span class="tree-icon">${icon}</span>`;
        }

        let html = `
                <div class="${nodeClass}" data-full-path="${node.fullPath}" data-is-leaf="${node.isLeaf}" data-type="${node.dataType || ''}" data-modality="${node.dataModality || ''}">
                    ${iconHtml}
                    <span class="tree-node-text">${node.name}</span>
        `;
        if (hasChildren) {
            const childEntries = Object.values(node.children);
            const shown = Math.min(childEntries.length, treeChildShown.get(node.fullPath) ?? TREE_CHILD_BATCH);
            html += '<div class="tree-children">';
            html += childEntries.slice(0, shown).map(c => renderTreeNodeHtml(c, level + 1)).join('');
            if (childEntries.length > shown) {
                html += treeMoreNodeHtml(node.fullPath, shown + TREE_CHILD_BATCH, childEntries.length - shown);
            }
            html += '</div>';
        }
        html += '</div>';
        return html;
    }

    function renderTreeNodes(treeData, level = 0) {
        const entries = Object.values(treeData);
        const key = level === 0 ? '__root__' : null;
        // 兼容旧调用：根层也分批（__root__ 计数），子层在 renderTreeNodeHtml 内分批
        if (key !== null) {
            const shown = Math.min(entries.length, treeChildShown.get(key) ?? TREE_CHILD_BATCH);
            return entries.slice(0, shown).map(n => renderTreeNodeHtml(n, level)).join('')
                + (entries.length > shown ? treeMoreNodeHtml(key, shown + TREE_CHILD_BATCH, entries.length - shown) : '');
        }
        return entries.map(n => renderTreeNodeHtml(n, level)).join('');
    }
    
    // 渲染数据源树
    function renderDataSourceTree(dataSources) {
        const treeContainer = document.getElementById('dataSourceTree');
        if (!dataSources || dataSources.length === 0) {
            treeContainer.innerHTML = '<div class="empty-placeholder">暂无数据资源</div>';
            return;
        }

        lastDataSourcePayload = dataSources;
        const treeData = buildTreeFromStringArray(dataSources);
        treeContainer.innerHTML = renderTreeNodes(treeData, 0);
        bindTreeEvents();
        ensureLeftMoreDelegation();
    }

    // 左侧树"显示更多"点击：定位树节点对象，增量渲染下一批子节点（只绑新节点）
    let leftMoreDelegated = false;
    function ensureLeftMoreDelegation() {
        if (leftMoreDelegated) return;
        leftMoreDelegated = true;
        const tree = document.getElementById('dataSourceTree');
        if (!tree) return;
        tree.addEventListener('click', (e) => {
            const more = e.target.closest('.tree-more-node');
            if (!more) return;
            e.stopPropagation();
            const path = more.getAttribute('data-more-path');
            const next = Number(more.getAttribute('data-more-next'));
            treeChildShown.set(path, next);
            const from = next - TREE_CHILD_BATCH;
            const findNode = (map) => {
                if (path === '__root__') return { children: map };
                for (const n of Object.values(map)) {
                    if (n.fullPath === path) return n;
                    const hit = findNodeInChildren(n, path);
                    if (hit) return hit;
                }
                return null;
            };
            const findNodeInChildren = (parent, target) => {
                for (const n of Object.values(parent.children || {})) {
                    if (n.fullPath === target) return n;
                    const hit = findNodeInChildren(n, target);
                    if (hit) return hit;
                }
                return null;
            };
            const nodeObj = findNode(buildTreeFromStringArray(lastDataSourcePayload || []));
            if (!nodeObj) return;
            const entries = Object.values(nodeObj.children || {});
            const level = path === '__root__' ? 0 : path.split('.').length;
            const batchHtml = entries.slice(from, next)
                .map(c => renderTreeNodeHtml(c, level)).join('');
            const remain = entries.length - next;
            const moreHtml = remain > 0 ? treeMoreNodeHtml(path, next + TREE_CHILD_BATCH, remain) : '';
            if (path === '__root__') {
                more.insertAdjacentHTML('beforebegin', batchHtml + moreHtml);
            } else {
                const parentChildren = tree.querySelector(`.tree-node[data-full-path="${window.CSS && CSS.escape ? CSS.escape(path) : path}"] > .tree-children`);
                if (!parentChildren) return;
                more.insertAdjacentHTML('beforebegin', batchHtml + moreHtml);
                parentChildren.querySelectorAll('.tree-node').forEach(bindLeftTreeNode);
            }
            more.remove();
        });
    }
    
    // 根据存储引擎类型获取图标
    function getStorageEngineIcon(type) {
        // 返回文字标识而不是图标，更明显
        const textMap = {
            0: '🔌',      // unknown
            1: '📊',       // iotdb12
            2: '📈',      // influxdb
            3: '📁',        // filesystem
            4: '🗄️',          // relational (MySQL, PostgreSQL等)
            5: '🍃',       // mongodb
            6: '⚡'        // redis
        };
        const icon = textMap[type] || '🗄️';
        console.log(`🔍 getStorageEngineIcon(${type}) = ${icon}`);
        return icon;
    }
    
    // 根据数据模态显示对应组件
    function displayNodeByModality(fullPath, dataModality) {
        if (window.showGlobalLoading) {
            window.showGlobalLoading('正在加载视图...');
        }

        // key/value节点的特殊处理仅在键值视图下且key和value兄弟节点共存时生效
        if (dataModality === 'key_value') {
            const parts = fullPath.split('.');
            const lastPart = parts[parts.length - 1];
            if (lastPart === 'key' || lastPart === 'value') {
                const parentPath = parts.slice(0, -1).join('.');
                // 检查兄弟节点中是否同时存在key和value
                const activeNode = document.querySelector('.left-sidebar .tree-node.active');
                if (activeNode) {
                    const parentNode = activeNode.parentElement;
                    const hasKey = parentNode.querySelector('[data-full-path="' + parentPath + '.key"]');
                    const hasValue = parentNode.querySelector('[data-full-path="' + parentPath + '.value"]');
                    if (hasKey && hasValue) {
                        const wildcardPath = parentPath + '*';
                        showKeyValueViewer(wildcardPath);
                        setTimeout(() => {
                            if (window.hideGlobalLoading) {
                                window.hideGlobalLoading();
                            }
                        }, 300);
                        return;
                    }
                }
            }
        }

        if (dataModality === 'relational') {
            const pathParts = fullPath.split('.');
            const parentPath = pathParts.slice(0, -1).join('.');
            showDatabaseTable(parentPath);
        } else if (dataModality === 'time_series') {
            showDataVisualization(fullPath);
        } else if (dataModality === 'file_system') {
            showFileSystemBrowser(fullPath);
        } else if (dataModality === 'key_value') {
            showKeyValueViewer(fullPath);
        } else if (dataModality === 'semi_structured') {
            showSemiStructuredViewer(fullPath);
        } else {
            showDataVisualization(fullPath);
        }

        // 延迟隐藏loading，给组件渲染时间
        setTimeout(() => {
            if (window.hideGlobalLoading) {
                window.hideGlobalLoading();
            }
        }, 300);
    }

    // 重新绑定树节点事件
    function bindLeftTreeNode(node) {
        const leftSidebarTree = document.querySelector('.left-sidebar .tree');
        node.addEventListener('click', function(e) {
                    e.stopPropagation();
                    
                    // 确保只处理左侧的节点
                    if (!node.closest('.left-sidebar')) {
                        return;
                    }
                    
                    // 先清除所有选中状态（仅限左侧）
                    leftSidebarTree.querySelectorAll('.tree-node.active').forEach(n => n.classList.remove('active'));
                    
                    // 设置当前选中
                    node.classList.add('active');
                    
                    // 获取节点的完整路径
                    const fullPath = node.getAttribute('data-full-path');
                    const isLeaf = node.getAttribute('data-is-leaf') === 'true';
                    
                    if (fullPath && isLeaf) {
                        selectedDataSource = fullPath;

                        const dataModality = node.getAttribute('data-modality')
                            || (fullPath.startsWith('knowledge_graphs') ? 'relational' : 'time_series');

                        // 每次点击节点时，下拉选自动跟随节点模态（空则默认时序视图）
                        if (modalitySwitch) {
                            modalitySwitch.value = dataModality;
                        }

                        displayNodeByModality(fullPath, dataModality);

                                                                        
                                                
                        // 如果是最后一级节点且不是文件夹/数据库图标类数据源，则显示“选择数据源”按钮
                                                
                        
                                            }
                    
                // 展开收起（如果有子节点）
                if (node.querySelector('.tree-children')) {
                    node.classList.toggle('expanded');
                }
        });
    }

    function bindTreeEvents() {
        const leftSidebarTree = document.querySelector('.left-sidebar .tree');
        if (leftSidebarTree) {
            const treeNodes = leftSidebarTree.querySelectorAll('.tree-node');
            treeNodes.forEach(bindLeftTreeNode);
        }
    }
    
    // 同步filesystem数据到右侧数据集
    // 大数据量保护：单数据集默认最多渲染 50 个版本节点，点击"显示全部"再展开；
    // 数据集数量多时默认折叠，避免 20 万版本一次性渲染成 DOM 拖垮页面
    const MAX_TREE_VERSIONS = 50;
    const DATASET_BATCH = 200;          // 数据集根节点分批大小
    let datasetTreeData = [];
    let datasetTreeDelegated = false;
    let datasetShown = DATASET_BATCH;   // 当前已渲染的数据集数
    let datasetTreeFilter = '';         // 名称过滤关键字

    function renderTreeChildren(dataset) {
        const versions = dataset.versions || [];
        const shown = versions.slice(0, MAX_TREE_VERSIONS);
        const hidden = versions.length - shown.length;
        return `${shown.map(version => treeVersionItemHtml(dataset.datasetName, version)).join('')}
                        ${hidden > 0 ? `
                            <div class="tree-node" data-is-leaf="false" data-expand-dataset="${escapeHtml(dataset.datasetName)}">
                                <span class="tree-node-text" style="color:#2563eb;">\u25b8 显示全部 ${versions.length} 个版本</span>
                            </div>` : ''}`;
    }

    function treeVersionItemHtml(datasetName, version) {
        const vId = version.versionId || version.createTime || version.id || '';
        return `
                            <div class="tree-node" data-is-leaf="true"
                                 data-dataset-name="${escapeHtml(datasetName)}"
                                 data-version-id="${vId}"
                                 data-full-path="${escapeHtml(version.storagePath)}">
                                <span class="tree-icon"></span>
                                <span class="tree-node-text">${escapeHtml(version.versionNo)}</span>
                            </div>
                        `;
    }

    async function loadDatasetTree() {
        const rightSidebarTree = document.getElementById('datasetTree');
        if (!rightSidebarTree) return;
        rightSidebarTree.innerHTML = '<div class="loading-placeholder">正在加载数据集...</div>';
        try {
            const result = await window.AppConfig.get('dataset', 'tree');
            if (!(result.success || result.code === 200) || !Array.isArray(result.data)) {
                rightSidebarTree.innerHTML = '<div class="error-placeholder">加载数据集失败</div>';
                return;
            }
            if (result.data.length === 0) {
                rightSidebarTree.innerHTML = '<div class="empty-placeholder">暂无数据集</div>';
                return;
            }
            datasetTreeData = result.data;
            datasetShown = DATASET_BATCH;
            renderDatasetTree();

            // 名称过滤（一次绑定）：点击放大镜或回车触发，不做输入即搜
            const filterInput = document.getElementById('datasetTreeFilter');
            if (filterInput && !filterInput._bound) {
                filterInput._bound = true;
                const applyDatasetFilter = () => {
                    datasetTreeFilter = filterInput.value.trim().toLowerCase();
                    datasetShown = DATASET_BATCH;
                    renderDatasetTree();
                };
                filterInput.addEventListener('keydown', (e) => {
                    if (e.key === 'Enter') applyDatasetFilter();
                });
                const searchBtn = document.getElementById('datasetTreeSearchBtn');
                if (searchBtn) searchBtn.addEventListener('click', applyDatasetFilter);
            }
            if (!datasetTreeDelegated) {
                datasetTreeDelegated = true;
                rightSidebarTree.addEventListener('click', onDatasetTreeClick);
            }
        } catch (error) {
            console.error('加载数据集树异常:', error);
            rightSidebarTree.innerHTML = '<div class="error-placeholder">网络错误，无法加载数据集</div>';
        }
    }

    // 右侧数据集树渲染：根节点分批 + 过滤；折叠数据集不渲染子节点
    function datasetVisibleList() {
        const kw = datasetTreeFilter.toLowerCase();
        const list = kw ? datasetTreeData.filter(d => (d.datasetName || '').toLowerCase().includes(kw)) : datasetTreeData;
        return list;
    }

    function datasetFolderHtml(dataset, forceExpanded) {
        const versions = dataset.versions || [];
        const shown = versions.slice(0, MAX_TREE_VERSIONS);
        const hidden = versions.length - shown.length;
        const childrenHtml = forceExpanded
            ? `<div class="tree-children">${renderTreeChildren(dataset)}</div>`
            : `<div class="tree-children" data-lazy="1"></div>`;
        return `
                <div class="tree-node ${forceExpanded ? 'expanded' : ''}" data-dataset-name="${escapeHtml(dataset.datasetName)}" data-is-leaf="false">
                    <span class="tree-icon folder-icon"></span>
                    <span class="tree-node-text">${escapeHtml(dataset.datasetName)}${versions.length > MAX_TREE_VERSIONS ? ` (${versions.length})` : ''}</span>
                    ${childrenHtml}
                </div>
            `;
    }

    function datasetMoreNodeHtml(total) {
        return `<div class="tree-node" data-more-datasets="1" data-is-leaf="false"><span class="tree-node-text" style="color:#2563eb;">\u25b8 显示更多数据集（已显示 ${Math.min(datasetShown, total)}/${total}）</span></div>`;
    }

    function renderDatasetTree() {
        const rightSidebarTree = document.getElementById('datasetTree');
        if (!rightSidebarTree) return;
        const list = datasetVisibleList();
        const collapseAll = datasetTreeData.length > 100 && !datasetTreeFilter;
        const shownList = list.slice(0, datasetShown);
        rightSidebarTree.innerHTML = shownList.map(d => datasetFolderHtml(d, !!datasetTreeFilter || !collapseAll)).join('')
            + (list.length > datasetShown ? datasetMoreNodeHtml(list.length) : '');
    }

    function onDatasetTreeClick(e) {
        const rightSidebarTree = document.getElementById('datasetTree');
        if (!rightSidebarTree) return;
        const node = e.target.closest('.tree-node');
        if (!node) return;
        const moreDatasets = node.getAttribute('data-more-datasets');
        if (moreDatasets) {
            // 增量追加下一批数据集文件夹（不整树重渲染，保留已展开状态）
            const list = datasetVisibleList();
            const start = datasetShown;
            datasetShown = Math.min(list.length, datasetShown + DATASET_BATCH);
            const collapseAll = datasetTreeData.length > 100 && !datasetTreeFilter;
            const batchHtml = list.slice(start, datasetShown)
                .map(d => datasetFolderHtml(d, !!datasetTreeFilter || !collapseAll)).join('');
            const moreHtml = datasetShown < list.length ? datasetMoreNodeHtml(list.length) : '';
            node.insertAdjacentHTML('beforebegin', batchHtml + moreHtml);
            node.remove();
            return;
        }
        const expandDatasetName = node.getAttribute('data-expand-dataset');
        if (expandDatasetName) {
            const dataset = datasetTreeData.find(d => d.datasetName === expandDatasetName);
            const children = node.parentElement;
            if (dataset && children) {
                children.innerHTML = (dataset.versions || []).map(v => treeVersionItemHtml(expandDatasetName, v)).join('');
                node.classList.add('expanded');
            }
            return;
        }
        const isLeaf = node.getAttribute('data-is-leaf') === 'true';
        rightSidebarTree.querySelectorAll('.tree-node.active').forEach(n => n.classList.remove('active'));
        node.classList.add('active');
        if (!isLeaf) {
            // 父节点：切换展开/折叠；懒加载容器首次展开时再渲染子节点
            const children = node.querySelector(':scope > .tree-children[data-lazy]');
            if (children && !children.dataset.loaded) {
                const dataset = datasetTreeData.find(d => d.datasetName === node.getAttribute('data-dataset-name'));
                if (dataset) {
                    children.innerHTML = renderTreeChildren(dataset);
                    children.dataset.loaded = '1';
                }
            }
            node.classList.toggle('expanded');
            return;
        }
        const rawVersionId = node.getAttribute('data-version-id');
        const versionId = rawVersionId && !isNaN(Number(rawVersionId)) ? Number(rawVersionId) : null;
        const datasetName = node.getAttribute('data-dataset-name');
        const storagePath = node.getAttribute('data-full-path');
        if (versionId) {
            showComponent('datasetHistory', { versionId, datasetName, storagePath });
            // 根据存储路径展开左侧树对应节点
            if (storagePath) {
                syncLeftTreeHighlight(storagePath);
            }
        } else {
            console.warn('versionId 为空，无法显示数据集历史', { rawVersionId, node });
        }
    }

    // ==================== 知识图谱右侧面板（分页查询+下拉加载，平铺列表非树形） ====================
    const KG_TREE_PAGE_SIZE = 10;   // 与原管理列表分页大小一致
    const kgTreeState = { page: 1, total: 0, loaded: 0, loading: false, filter: '' };

    function kgNodeHtml(g) {
        return `
                <div class="tree-node kg-node" data-is-leaf="true" data-kg-name="${escapeHtml(g.name || '')}"
                     title="节点路径: ${escapeHtml(g.nodePath || '')}&#10;边路径: ${escapeHtml(g.edgePath || '')}&#10;操作人: ${escapeHtml(g.operator || g.owner || '-')}">
                    <span class="kg-node-icon">图</span>
                    <span class="tree-node-text">${escapeHtml(g.name || '')}</span>
                </div>
            `;
    }

    /**
     * 沿用原管理列表的查询逻辑：query按页查询，第一页时同步count刷新总数；
     * reset=true时回到第一页（初始加载/点击搜索），否则向下追加当前页（下拉加载）
     */
    async function loadKnowledgeGraphTree(reset = true) {
        const tree = document.getElementById('knowledgeGraphTree');
        if (!tree || kgTreeState.loading) return;
        const filterInput = document.getElementById('knowledgeGraphTreeFilter');
        if (reset) {
            kgTreeState.page = 1;
            kgTreeState.filter = filterInput ? filterInput.value.trim() : '';
            tree.innerHTML = '<div class="loading-placeholder">正在加载知识图谱...</div>';
        }
        kgTreeState.loading = true;
        try {
            const result = await window.AppConfig.post('knowledgeGraph', 'query', {
                pageNum: kgTreeState.page,
                pageSize: KG_TREE_PAGE_SIZE,
                name: kgTreeState.filter || null
            });
            if (!(result.success || result.code === 200) || !Array.isArray(result.data)) {
                if (reset) {
                    tree.innerHTML = '<div class="error-placeholder">加载知识图谱失败</div>';
                }
                return;
            }
            const graphs = result.data;

            if (kgTreeState.page === 1) {
                // 与原列表一致：第一页时刷新总数
                kgTreeState.total = 0;
                try {
                    const countRes = await window.AppConfig.post('knowledgeGraph', 'count', { name: kgTreeState.filter || null });
                    if (countRes.code === 200 && countRes.data !== undefined && countRes.data !== null) {
                        kgTreeState.total = Number(countRes.data) || 0;
                    }
                } catch (ignore) { /* count失败时以当前页数量兜底 */ }
                if (graphs.length === 0) {
                    tree.innerHTML = `<div class="empty-placeholder">${kgTreeState.filter ? '未找到匹配的知识图谱' : '暂无知识图谱，可通过菜单"知识图谱→知识图谱构建"导入'}</div>`;
                    return;
                }
                tree.innerHTML = '';
            }

            // 移除上一页尾部的加载提示行后追加本页节点
            const moreRow = tree.querySelector('.kg-load-more');
            if (moreRow) moreRow.remove();
            tree.insertAdjacentHTML('beforeend', graphs.map(kgNodeHtml).join(''));

            kgTreeState.loaded = (kgTreeState.page - 1) * KG_TREE_PAGE_SIZE + graphs.length;
            if (kgTreeState.loaded < kgTreeState.total) {
                tree.insertAdjacentHTML('beforeend',
                    `<div class="kg-load-more">↓ 下拉加载更多（已加载 ${kgTreeState.loaded}/${kgTreeState.total}）</div>`);
            }
            bindKnowledgeGraphTreeEvents(tree);
        } catch (error) {
            console.error('加载知识图谱树异常:', error);
            if (reset) {
                tree.innerHTML = '<div class="error-placeholder">网络错误，无法加载知识图谱</div>';
            }
        } finally {
            kgTreeState.loading = false;
        }
    }

    function bindKnowledgeGraphTreeEvents(tree) {
        if (tree._kgBound) return;
        tree._kgBound = true;
        tree.addEventListener('click', onKnowledgeGraphTreeClick);
        // 下拉加载：滚动到底部自动加载下一页
        tree.addEventListener('scroll', () => {
            if (kgTreeState.loading || kgTreeState.loaded >= kgTreeState.total) return;
            if (tree.scrollTop + tree.clientHeight >= tree.scrollHeight - 30) {
                const moreRow = tree.querySelector('.kg-load-more');
                if (moreRow) moreRow.textContent = '正在加载...';
                kgTreeState.page += 1;
                loadKnowledgeGraphTree(false);
            }
        });
        // 名称搜索已升级为知识图谱 SQL 查询入口（与左侧 SQL 搜索框同款交互）
        const kgSqlInput = document.getElementById('kgSqlQueryInput');
        if (kgSqlInput) {
            kgSqlInput.addEventListener('keydown', (e) => {
                if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                    e.preventDefault();
                    runKnowledgeGraphSql();
                }
            });
        }
        const kgSqlBtn = document.getElementById('btn-kg-sql-execute');
        if (kgSqlBtn) {
            kgSqlBtn.addEventListener('click', () => runKnowledgeGraphSql());
        }
    }

    /**
     * 右侧知识图谱栏 SQL 快捷查询：与左侧 SQL 搜索框对齐。
     * 语句中需写明 knowledge_graphs.<图谱名>.nodes/edges，执行时打开详情页并自动运行；
     * 历史与「知识图谱查询」入口页共用 kg_entry_history_v1。
     */
    function runKnowledgeGraphSql() {
        const input = document.getElementById('kgSqlQueryInput');
        const sql = (input?.value || '').trim();
        if (!sql) {
            if (window.showToast) window.showToast('请输入知识图谱 SQL 查询语句', 'warning');
            return;
        }
        const m = /knowledge_graphs\.([0-9A-Za-z_\-\u4e00-\u9fa5]+)\.(?:nodes|edges)\b/i.exec(sql);
        if (!m) {
            if (window.showToast) window.showToast('请在 SQL 中写明 knowledge_graphs.图谱名.nodes 或 .edges', 'warning');
            return;
        }
        const name = m[1];
        try {
            const KEY = 'kg_entry_history_v1';
            const arr = JSON.parse(localStorage.getItem(KEY) || '[]');
            const list = (Array.isArray(arr) ? arr : []).filter(s => s !== sql);
            list.unshift(sql);
            localStorage.setItem(KEY, JSON.stringify(list.slice(0, 50)));
        } catch (ignore) { /* 历史记录失败不影响执行 */ }
        if (window.syncKnowledgeGraphTree) window.syncKnowledgeGraphTree(name);
        showComponent('knowledgeGraphDetail', { name, skipInitialSample: true });
        setTimeout(() => {
            const detail = document.getElementById('knowledgeGraphDetail');
            if (!detail) return;
            if (typeof detail.setQuerySql === 'function') detail.setQuerySql(sql);
            if (typeof detail.focusQuery === 'function') detail.focusQuery();
            if (typeof detail.runGraphQuery === 'function') detail.runGraphQuery();
        }, 120);
    }

    function onKnowledgeGraphTreeClick(e) {
        const node = e.target.closest('.tree-node');
        if (!node || !node.dataset.kgName) return;
        const tree = document.getElementById('knowledgeGraphTree');
        tree.querySelectorAll('.tree-node.active').forEach(n => n.classList.remove('active'));
        node.classList.add('active');
        // 点击图谱在工作区显示详情（与modelDetail一致）
        showComponent('knowledgeGraphDetail', { name: node.dataset.kgName });
    }

    /** 顶部菜单/ribbon「知识图谱查询」入口：打开图谱列表与查询入口页（与右侧栏、详情联动） */
    function openKnowledgeGraphQuery() {
        showComponent('knowledgeGraphList');
    }

    /** 详情内切换图谱时，同步右侧图谱树高亮 */
    function syncKnowledgeGraphTree(name) {
        const tree = document.getElementById('knowledgeGraphTree');
        if (!tree || !name) return;
        tree.querySelectorAll('.tree-node').forEach(n => {
            n.classList.toggle('active', n.dataset.kgName === name);
        });
    }

    window.loadKnowledgeGraphTree = loadKnowledgeGraphTree;
    window.openKnowledgeGraphQuery = openKnowledgeGraphQuery;
    window.syncKnowledgeGraphTree = syncKnowledgeGraphTree;

    // 血缘图点击版本后，同步左侧数据源树高亮对应节点（展开父链、前缀匹配兜底）
    function syncLeftTreeHighlight(storagePath) {
        const leftSidebarTree = document.getElementById('dataSourceTree');
        if (!leftSidebarTree) return;
        leftSidebarTree.querySelectorAll('.tree-node.highlighted').forEach(node => {
            node.classList.remove('highlighted');
        });
        leftSidebarTree.querySelectorAll('.tree-node.expanded').forEach(node => {
            node.classList.remove('expanded');
        });
        let targetNode = leftSidebarTree.querySelector(`.tree-node[data-full-path="${storagePath}"]`);
        if (!targetNode) {
            const allNodes = leftSidebarTree.querySelectorAll('.tree-node[data-full-path]');
            let bestMatch = null;
            let maxMatchLength = 0;
            for (const node of allNodes) {
                const nodePath = node.getAttribute('data-full-path');
                if (nodePath && storagePath.startsWith(nodePath)) {
                    if (nodePath.length > maxMatchLength) {
                        maxMatchLength = nodePath.length;
                        bestMatch = node;
                    }
                }
            }
            targetNode = bestMatch;
        }
        if (targetNode) {
            const isLeafNode = targetNode.getAttribute('data-is-leaf') === 'true';
            if (isLeafNode) {
                let parent = targetNode.parentElement;
                let directParentNode = null;
                while (parent && parent.classList.contains('tree-children')) {
                    const parentNode = parent.parentElement;
                    if (parentNode && parentNode.classList.contains('tree-node')) {
                        parentNode.classList.add('expanded');
                        if (!directParentNode) {
                            directParentNode = parentNode;
                        }
                    }
                    parent = parentNode ? parentNode.parentElement : null;
                }
                targetNode.classList.add('highlighted');
                if (directParentNode) {
                    directParentNode.classList.add('active');
                }
            } else {
                let parent = targetNode.parentElement;
                while (parent && parent.classList.contains('tree-children')) {
                    const parentNode = parent.parentElement;
                    if (parentNode && parentNode.classList.contains('tree-node')) {
                        parentNode.classList.add('expanded');
                    }
                    parent = parentNode ? parentNode.parentElement : null;
                }
                targetNode.classList.add('expanded');
                targetNode.classList.add('highlighted');
                targetNode.classList.add('active');
            }
            targetNode.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
    }

    window.loadDatasetTree = loadDatasetTree;

    // 监听血缘图谱点击节点事件，高亮右侧数据集树和左侧数据源树对应节点
    document.addEventListener('highlight-dataset-version', function(e) {
        const versionId = e.detail.versionId;
        const storagePath = e.detail.storagePath;
        console.log('血缘图谱点击节点，高亮左右侧边栏节点:', { versionId, storagePath });
        
        // 高亮右侧数据集树
        const rightSidebarTree = document.getElementById('datasetTree');
        if (rightSidebarTree) {
            // 清除所有高亮
            rightSidebarTree.querySelectorAll('.tree-node.highlighted').forEach(node => {
                node.classList.remove('highlighted');
            });
            
            // 高亮对应的版本节点
            const targetNode = rightSidebarTree.querySelector(`.tree-node[data-version-id="${versionId}"]`);
            if (targetNode) {
                // 先展开父节点
                let parent = targetNode.parentElement;
                while (parent && parent.classList.contains('tree-children')) {
                    const parentNode = parent.parentElement;
                    if (parentNode && parentNode.classList.contains('tree-node')) {
                        parentNode.classList.add('expanded');
                    }
                    parent = parentNode ? parentNode.parentElement : null;
                }
                targetNode.classList.add('highlighted');
                targetNode.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
            }
        }
        
        // 高亮左侧数据源树（根据存储路径）
        if (storagePath) {
            const leftSidebarTree = document.getElementById('dataSourceTree');
            if (leftSidebarTree) {
                // 清除所有高亮
                leftSidebarTree.querySelectorAll('.tree-node.highlighted').forEach(node => {
                    node.classList.remove('highlighted');
                });
                
                // 使用原始存储路径（保持双反斜杠）
                console.log('原始存储路径:', storagePath);
                
                // 尝试找到完全匹配存储路径的节点
                let targetNode = leftSidebarTree.querySelector(`.tree-node[data-full-path="${storagePath}"]`);
                
                // 如果没有完全匹配，尝试前缀匹配（存储路径可能包含版本号）
                if (!targetNode) {
                    const allNodes = leftSidebarTree.querySelectorAll('.tree-node[data-full-path]');
                    let bestMatch = null;
                    let maxMatchLength = 0;
                    
                    for (const node of allNodes) {
                        const nodePath = node.getAttribute('data-full-path');
                        if (nodePath && storagePath.startsWith(nodePath)) {
                            // 选择匹配长度最长的节点（避免匹配到根节点）
                            if (nodePath.length > maxMatchLength) {
                                maxMatchLength = nodePath.length;
                                bestMatch = node;
                            }
                        }
                    }
                    targetNode = bestMatch;
                }
                
                if (targetNode) {
                    console.log('找到目标节点:', targetNode);
                    // 先展开所有父节点（血缘图谱点击不收起其他节点）
                    let parent = targetNode.parentElement;
                    while (parent && parent.classList.contains('tree-children')) {
                        const parentNode = parent.parentElement;
                        if (parentNode && parentNode.classList.contains('tree-node')) {
                            parentNode.classList.add('expanded');
                            console.log('展开父节点:', parentNode);
                        }
                        parent = parentNode ? parentNode.parentElement : null;
                    }
                    targetNode.classList.add('highlighted');
                    targetNode.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
                } else {
                    console.log('未找到匹配的节点，路径:', storagePath);
                }
            }
        }
    });

    function escapeHtml(value) {
        return String(value == null ? '' : value)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function syncFilesystemToModelAssets(allData) {
        loadDatasetTree();
    }
    
    // 将loadDataSourceTree函数暴露到全局作用域，供其他组件调用
    window.loadDataSourceTree = loadDataSourceTree;
});

// 全局函数：显示修改密码弹窗
window.showChangePasswordModal = function() {
    const changePasswordComponent = document.querySelector('change-password');
    if (changePasswordComponent) {
        changePasswordComponent.show(); // 使用 show() 而不是 showModal()
    }
};

// 用户头像点击事件（修改密码）- 已移至 change-password 组件内部处理

// 全局函数：显示用户手册
window.showUserManual = function() {
    // 创建模态框
    const modalOverlay = document.createElement('div');
    modalOverlay.className = 'modal-overlay';
    modalOverlay.style.cssText = `
        position: fixed;
        top: 0;
        left: 0;
        width: 100%;
        height: 100%;
        background: rgba(0, 0, 0, 0.5);
        display: flex;
        align-items: center;
        justify-content: center;
        z-index: 10000;
    `;
    
    // 创建模态框内容容器
    const modalContainer = document.createElement('div');
    modalContainer.className = 'app-modal-box';
    modalContainer.style.cssText = `
        width: 90%;
        height: 90%;
        max-width: 1400px;
        max-height: 900px;
        background: white;
        border-radius: 8px;
        box-shadow: 0 4px 20px rgba(0, 0, 0, 0.3);
        overflow: hidden;
        position: relative;
        display: flex;
        flex-direction: column;
    `;
    
    // 加载用户手册内容
    fetch('./components/user-manual/user-manual.html')
        .then(response => response.text())
        .then(html => {
            modalContainer.innerHTML = html;
            
            // 获取用户手册容器并确保可以滚动
            const userManualContainer = modalContainer.querySelector('.user-manual-container');
            if (userManualContainer) {
                userManualContainer.style.overflowY = 'auto';
                userManualContainer.style.height = '100%';
            }
            
            // 适配暗黑模式
            if (document.documentElement.classList.contains('dark-mode')) {
                modalContainer.querySelector('.user-manual-container').classList.add('dark-mode');
            }
        })
        .catch(error => {
            console.error('加载用户手册失败:', error);
            modalContainer.innerHTML = `
                <div style="padding: 40px; text-align: center;">
                    <h3>加载用户手册失败</h3>
                    <p>请检查网络连接或稍后重试</p>
                    <button onclick="this.closest('.modal-overlay').remove()" style="
                        padding: 8px 16px;
                        background: #1890ff;
                        color: white;
                        border: none;
                        border-radius: 4px;
                        cursor: pointer;
                    ">关闭</button>
                </div>
            `;
        });
    
    // 点击遮罩关闭
    modalOverlay.addEventListener('click', function(e) {
        if (e.target === modalOverlay) {
            modalOverlay.remove();
        }
    });
    
    // 添加到页面
    modalOverlay.appendChild(modalContainer);
    document.body.appendChild(modalOverlay);
    
    // ESC键关闭
    const escHandler = function(e) {
        if (e.key === 'Escape') {
            modalOverlay.remove();
            document.removeEventListener('keydown', escHandler);
        }
    };
    document.addEventListener('keydown', escHandler);
};

// 全局函数：关闭用户手册
window.closeUserManual = function() {
    const modal = document.querySelector('.modal-overlay');
    if (modal) {
        modal.remove();
    }
};

// 全局函数：关闭关于对话框
window.closeAbout = function() {
    const modal = document.querySelector('.modal-overlay');
    if (modal) {
        modal.remove();
    }
};

// 全局函数：显示关于对话框
window.showAbout = function() {
    // 创建模态框
    const modalOverlay = document.createElement('div');
    modalOverlay.className = 'modal-overlay';
    modalOverlay.style.cssText = `
        position: fixed;
        top: 0;
        left: 0;
        width: 100%;
        height: 100%;
        background: rgba(0, 0, 0, 0.5);
        display: flex;
        align-items: center;
        justify-content: center;
        z-index: 10000;
    `;
    
    // 创建模态框内容容器
    const modalContainer = document.createElement('div');
    modalContainer.className = 'app-modal-box';
    modalContainer.style.cssText = `
        width: 500px;
        max-width: 90vw;
        height: 600px;
        max-height: 90vh;
        background: white;
        border-radius: 12px;
        box-shadow: 0 8px 32px rgba(0, 0, 0, 0.2);
        overflow: hidden;
        position: relative;
    `;
    
    // 加载关于页面内容
    fetch('./components/about/about.html')
        .then(response => response.text())
        .then(html => {
            modalContainer.innerHTML = html;
            
            // 适配暗黑模式
            if (document.documentElement.classList.contains('dark-mode')) {
                modalContainer.querySelector('.about-container').classList.add('dark-mode');
            }
        })
        .catch(error => {
            console.error('加载关于页面失败:', error);
            modalContainer.innerHTML = `
                <div style="padding: 40px; text-align: center; height: 100%; display: flex; flex-direction: column; justify-content: center;">
                    <h3>加载失败</h3>
                    <p>无法加载关于页面</p>
                    <button onclick="this.closest('.modal-overlay').remove()" style="
                        padding: 8px 16px;
                        background: #1890ff;
                        color: white;
                        border: none;
                        border-radius: 4px;
                        cursor: pointer;
                        margin-top: 20px;
                    ">关闭</button>
                </div>
            `;
        });
    
    // 点击遮罩关闭
    modalOverlay.addEventListener('click', function(e) {
        if (e.target === modalOverlay) {
            modalOverlay.remove();
        }
    });
    
    // 添加到页面
    modalOverlay.appendChild(modalContainer);
    document.body.appendChild(modalOverlay);
    
    // ESC键关闭
    const escHandler = function(e) {
        if (e.key === 'Escape') {
            modalOverlay.remove();
            document.removeEventListener('keydown', escHandler);
        }
    };
    document.addEventListener('keydown', escHandler);
};
