/**
 * 按钮和菜单项ID映射配置
 * 用于将文本绑定改为ID绑定，提高代码的可维护性和国际化支持
 */

// 按钮ID到功能的映射
const BUTTON_ID_MAP = {
    'btn-analyze': {
        text: '分析',
        action: 'showVisualAnalysis'
    },
    'btn-add': {
        text: '注册',
        action: 'showRegisterEmbedded'
    },
    'btn-upload': {
        text: '上传',
        action: 'showModelUpload'
    },
    'btn-import': {
        text: '导入',
        action: 'showImportData'
    },
    'btn-download': {
        text: '下载',
        action: 'handleDownload'
    },
    'btn-delete': {
        text: '删除',
        action: 'handleDeleteModel'
    },
    'btn-unload': {
        text: '卸载',
        action: 'handleRemoveDataSource'
    },
    'btn-manage': {
        text: '管理',
        action: 'showDataSourceList'
    },
    'btn-edit': {
        text: '编辑',
        action: 'handleEditModel'
    },
    'btn-parse': {
        text: '解析',
        action: 'showParsingRules'
    },
    'btn-link': {
        text: '关联',
        action: 'showAssociationRules'
    },
    'btn-dataset-add': {
        text: '创建',
        action: 'showDatasetCreate'
    },
    'btn-dataset-delete': {
        text: '禁用',
        action: 'handleToggleDataset'
    },
    'btn-job-orchestrate': {
        text: '编排',
        action: 'showTransformOrchestrate'
    },
    'btn-job-manage': {
        text: '任务',
        action: 'showTransformJobManagement'
    },
    'btn-sql-snippet': {
        text: 'SQL',
        action: 'showSqlSnippetManagement'
    },
    'btn-func-transform': {
        text: 'Transform',
        action: 'showTransformManagement'
    },
    'btn-func-udf': {
        text: 'UDF',
        action: 'showUdfManagement'
    },
    'btn-kg-query': {
        text: '知识图谱查询',
        action: 'showKnowledgeGraphQuery'
    },
    'btn-kg-upload': {
        text: '上传',
        action: 'showKnowledgeGraphUpload'
    }
};

// 菜单项ID到功能的映射
const MENU_ID_MAP = {
    'menu-data-source-management': {
        text: '数据源管理',
        action: 'showDataSourceList'
    },
    'menu-register-heterogeneous-data-source': {
        text: '注册异构数据源',
        action: 'showRegisterEmbedded'
    },
    'menu-import-data': {
        text: '导入数据',
        action: 'showImportData'
    },
    'menu-upload-model-file': {
        text: '上传模型文件',
        action: 'showModelUpload'
    },
    'menu-download-model-file': {
        text: '下载模型文件',
        action: 'handleDownload'
    },
    'menu-remove-model-asset': {
        text: '移除模型资产',
        action: 'handleDeleteModel'
    },
    'menu-edit-meta-model-archive': {
        text: '编辑元模型档案',
        action: 'handleEditModel'
    },
    'menu-configure-parsing-rules': {
        text: '配置解析规则',
        action: 'showParsingRules'
    },
    'menu-association-rule-configuration': {
        text: '关联规则配置',
        action: 'showAssociationRules'
    },
    'menu-numerical-and-curve-analysis': {
        text: '数值与曲线分析',
        action: 'showVisualAnalysis'
    },
    'menu-clear-workspace': {
        text: '清空工作区',
        action: 'clearWorkspace'
    },
    'menu-light-mode': {
        text: '明亮模式',
        action: 'setLightMode'
    },
    'menu-dark-mode': {
        text: '暗黑模式',
        action: 'setDarkMode'
    },
    'menu-user-manual': {
        text: '用户手册',
        action: 'showUserManual'
    },
    'menu-about': {
        text: '关于',
        action: 'showAbout'
    },
    'menu-dataset-create': {
        text: '创建数据集',
        action: 'showDatasetCreate'
    },
    'menu-dataset-delete': {
        text: '禁用数据集',
        action: 'handleToggleDataset'
    },
    'menu-scene-analysis': {
        text: '管理分析',
        action: 'showSceneAnalysis'
    },
    'menu-job-orchestration': {
        text: '编排Transform作业',
        action: 'showTransformOrchestrate'
    },
    'menu-job-management': {
        text: 'Transform任务管理',
        action: 'showTransformJobManagement'
    },
    'menu-evaluation-criteria': {
        text: '评价准则',
        action: 'showEvaluationCriteria'
    },
    'menu-quality-assessment': {
        text: '质量测评',
        action: 'showQualityAssessment'
    },
    'menu-knowledge-graph-query': {
        text: '知识图谱查询',
        action: 'showKnowledgeGraphQuery'
    },
    'menu-knowledge-graph-upload': {
        text: '知识图谱上传',
        action: 'showKnowledgeGraphUpload'
    }
};

// 根据按钮ID获取对应的动作
function getButtonAction(buttonId) {
    const buttonConfig = BUTTON_ID_MAP[buttonId];
    return buttonConfig ? buttonConfig.action : null;
}

// 根据菜单ID获取对应的动作
function getMenuAction(menuId) {
    const menuConfig = MENU_ID_MAP[menuId];
    return menuConfig ? menuConfig.action : null;
}

// 根据按钮ID获取对应的文本
function getButtonText(buttonId) {
    const buttonConfig = BUTTON_ID_MAP[buttonId];
    return buttonConfig ? buttonConfig.text : '';
}

// 根据菜单ID获取对应的文本
function getMenuText(menuId) {
    const menuConfig = MENU_ID_MAP[menuId];
    return menuConfig ? menuConfig.text : '';
}
