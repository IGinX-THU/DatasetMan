/**
 * 应用全局配置文件
 * 前后端分离配置
 */
window.AppConfig = {
    // API基础配置
    api: {
        // baseURL: 'http://localhost:8081', // 可配置的API域名
        baseURL: window.location.origin, // 可配置的API域名
        // 前端请求超时时间（毫秒），建议略小于后端超时时间
        timeout: 300000,
        headers: {
            'Content-Type': 'application/json'
        }
    },
    
    // 认证配置
    auth: {
        tokenKey: 'jwtToken', // 使用JWT token
        token: null,
        tokenHeader: 'Authorization',
        refreshTokenKey: 'refreshToken',
        usernameKey: 'username'
    },
    
    // API端点
    endpoints: {
        // 认证相关
        auth: {
            login: '/api/auth/login',
            logout: '/api/auth/logout',
            refresh: '/api/auth/refresh',
            verify: '/api/auth/verify',
            user: '/api/auth/user'
        },
        // 数据源相关
        datasource: {
            register: '/api/datasource/register',
            list: '/api/datasource/list',
            remove: '/api/datasource/remove',
            test: '/api/datasource/test',
            tree: '/api/datasource/tree',
            archives: '/api/datasource/archives',
            archiveUpdate: '/api/datasource/archive/update',
            metaPropsUpload: '/api/datasource/meta-props/upload',
            metaPropsTemplate: '/api/datasource/meta-props/template'
        },
        // 数据查询相关
        data: {
            query: '/api/data/query',
            'fs/query': '/api/data/fs/query',
            'relational/query': '/api/data/relational/query',
            'relational/count': '/api/data/relational/count',
            'relational/export': '/api/data/relational/export',
            'time-range': '/api/data/time-range',
            querysql: '/api/data/querysql',
            import: '/api/data/import',
            export: '/api/data/export',
            delete: '/api/data/delete'
        },
        // 模型生成相关
        generation: {
            generate: '/api/generation/generate',
            preview: '/api/generation/preview',
            download: '/api/generation/download',
            list: '/api/generation/list'
        },
        // 模型文件相关
        modelFiles: {
            list: '/api/model-files/list',
            save: '/api/model-files/save',
            delete: '/api/model-files/delete',
            content: '/api/model-files/content'
        },
        // 关联规则相关
        associationRules: {
            query: '/api/association/rules/query',
            count: '/api/association/rules/count',
            detail: '/api/association/rules/detail',
            delete: '/api/association/rules/delete',
            save: '/api/association/rules/save',
            'validate-name': '/api/association/rules/validate-name'
        },
        // 解析规则相关
        parsingRules: {
            query: '/api/parsing/rules/query',
            count: '/api/parsing/rules/count',
            detail: '/api/parsing/rules/detail',
            delete: '/api/parsing/rules/delete',
            save: '/api/parsing/rules/save',
            'validate-name': '/api/parsing/rules/validate-name'
        },
        // 用户管理相关
        userManagement: {
            query: '/api/user/query',
            count: '/api/user/count',
            detail: '/api/user/detail',
            update: '/api/user/update',
            save: '/api/user/save',
            delete: '/api/user/delete',
            all: '/api/user/all',
            'change-password': '/api/user/change-password'
        },
        dataPermission: {
            'owner-tables': '/api/data-permission/owner-tables',
            query: '/api/data-permission/query',
            count: '/api/data-permission/count',
            update: '/api/data-permission/update',
            delete: '/api/data-permission/delete/{tablePrefix}'
        },
        // 模型相关
        model: {
            upload: '/api/model/upload',
            download: '/api/model/download',
            metas: '/api/model/metas',
            history: '/api/model/history',
            delete: '/api/model/delete',
            extractModelFile: '/api/model/extractModelFile'
        },
        // 任务相关
        task: {
            run: '/api/task/run',
            'validate-uniqueness': '/api/task/validate-uniqueness',
            stop: '/api/task/stop',
            log: '/api/task/log',
            query: '/api/task/query',
            count: '/api/task/count',
            detail: '/api/task/detail',
            'delete': '/api/task/delete',
            'upload-report': '/api/task/upload-report',
            'package-download': '/api/task/package-download'
        },
        // 数据集相关
        dataset: {
            create: '/api/dataset/create',
            preview: '/api/dataset/preview',
            tree: '/api/dataset/tree',
            versionMetas: '/api/dataset/version/metas',
            changes: '/api/dataset/changes',
            lineage: '/api/dataset/lineage',
            lineageFork: '/api/dataset/lineage/fork',
            lineageForkStatus: '/api/dataset/lineage/fork/status',
            versionDelete: '/api/dataset/version/delete',
            versionToggle: '/api/dataset/version/toggle',
            versionUpdate: '/api/dataset/version/update',
            save: '/api/dataset/save',
            testsql: '/api/dataset/testsql',
            metas: '/api/dataset/metas',
            delete: '/api/dataset/delete'
        },
        // 函数档案（说明等冗余信息的更新）
        function: {
            archiveUpdate: '/api/function/archive/update'
        },
        // Transform相关
        transform: {
            register: '/api/function/register/transform',
            delete: '/api/function/delete/{name}',
            query: '/api/function/query/{type}',
            download: '/api/function/download/transform/{fileName}'
        },
        // UDF相关
        udf: {
            register: '/api/function/register/udf',
            delete: '/api/function/delete/{name}',
            query: '/api/function/query/{type}',
            download: '/api/function/download/udf/{fileName}'
        },
        // SQL脚本相关
        sqlSnippet: {
            save: '/api/sql-snippet/save',
            list: '/api/sql-snippet/list',
            metas: '/api/sql-snippet/metas',
            delete: '/api/sql-snippet/delete'
        },
        // 知识图谱相关
        knowledgeGraph: {
            upload: '/api/knowledge-graph/upload',
            uploadChunk: '/api/knowledge-graph/upload-chunk',
            importChunks: '/api/knowledge-graph/import-chunks',
            importStatus: '/api/knowledge-graph/import-status',
            query: '/api/knowledge-graph/query',
            count: '/api/knowledge-graph/count',
            'validate-name': '/api/knowledge-graph/validate-name',
            data: '/api/knowledge-graph/data',
            sample: '/api/knowledge-graph/sample',
            neighbors: '/api/knowledge-graph/neighbors',
            'query-graph': '/api/knowledge-graph/query-graph',
            'query-graph-auto': '/api/knowledge-graph/query-graph-auto',
            'query-graph-full-auto': '/api/knowledge-graph/query-graph-full-auto',
            'query-graph-stream': '/api/knowledge-graph/query-graph-stream',
            'query-graph-full-stream': '/api/knowledge-graph/query-graph-full-stream',
            'query-multi': '/api/knowledge-graph/query-multi',
            'cypher': '/api/knowledge-graph/cypher',
            'index-status': '/api/knowledge-graph/index-status',
            'index-rebuild': '/api/knowledge-graph/index-rebuild'
        },
        // Transform作业相关
        job: {
            save: '/api/job/save',
            query: '/api/job/query',
            count: '/api/job/count',
            detail: '/api/job/detail',
            delete: '/api/job/delete'
        },
        // Transform任务管理相关
        transformJob: {
            query: '/api/transform-job/query',
            count: '/api/transform-job/count',
            detail: '/api/transform-job/detail/{jobId}',
            commit: '/api/transform-job/commit/{createTime}',
            status: '/api/transform-job/status/{jobId}',
            cancel: '/api/transform-job/cancel/{jobId}'
        },
        // Transform作业编排相关
        transformCompare: {
            save: '/api/transform-compare/save',
            query: '/api/transform-compare/query',
            count: '/api/transform-compare/count',
            detail: '/api/transform-compare/detail',
            delete: '/api/transform-compare/delete'
        },
        // 评价准则
        evaluationCriteria: {
            save: '/api/evaluation-criteria/save',
            query: '/api/evaluation-criteria/query',
            count: '/api/evaluation-criteria/count',
            detail: '/api/evaluation-criteria/detail',
            delete: '/api/evaluation-criteria/delete'
        },
        // 质量测评
        qualityAssessment: {
            save: '/api/quality-assessment/save',
            query: '/api/quality-assessment/query',
            count: '/api/quality-assessment/count',
            detail: '/api/quality-assessment/detail',
            delete: '/api/quality-assessment/delete',
            autoDetect: '/api/quality-assessment/auto-detect',
            report: '/api/quality-assessment/report'
        }
    },
    
    // 字段映射配置
    fieldMapping: {
        // 数据源注册字段映射
        datasource: {
            // 前端字段名 -> 后端字段名
            alias: 'alias',           // 数据源名称
            type: 'type',             // 数据源类型  
            host: 'ip',               // 主机地址 -> IP
            port: 'port',             // 端口
            username: 'username',      // 用户名
            password: 'password',      // 密码
            description: 'extraParams', // 描述 -> 额外参数
            database: 'extraParams',   // 数据库名称 -> 额外参数
            // 其他字段都放入extraParams
        }
    },
    
    // 水印配置
    // 可以通过修改以下配置来自定义水印效果
    watermark: {
        text: '清华大学大数据系统软件国家工程研究中心', // 水印文本内容
        opacity: 0.1,                                        // 透明度 (0-1)
        fontSize: 48,                                        // 字体大小（像素）
        color: '#999',                                       // 水印颜色
        rotation: -45,                                       // 旋转角度（度）
        enable: true                                         // 是否启用水印
    },
    
    // 获取认证头
    getAuthHeaders() {
        const headers = { ...this.api.headers };
        const token = this.getToken();
        if (token) {
            headers[this.auth.tokenHeader] = `Bearer ${token}`;
        }
        return headers;
    },
    
    // 获取完整的API URL
    getApiUrl(module, endpoint) {
        if (!this.endpoints[module] || !this.endpoints[module][endpoint]) {
            console.error(`API端点不存在: ${module}.${endpoint}`);
            return this.api.baseURL + '/' + String(endpoint).replace(/^\/+/, '');
        }
        return this.api.baseURL + this.endpoints[module][endpoint];
    },
    
    // 统一API调用方法
    async request(url, options = {}) {
        // loading=false 表示该请求不触发全局loading（如登录、token验证等认证类请求）
        const { loading = true, ...fetchOptions } = options;
        const config = {
            method: 'GET',
            headers: this.getAuthHeaders(),
            ...fetchOptions
        };

        // 如果是登录或刷新接口，不需要token
        if (url.includes('/api/auth/login') || url.includes('/api/auth/refresh')) {
            delete config.headers[this.auth.tokenHeader];
        }

        // 创建AbortController用于超时控制
        const controller = new AbortController();
        const timeoutId = setTimeout(() => {
            controller.abort();
            console.error(`请求超时: ${url} (超时时间: ${this.api.timeout}ms)`);
        }, this.api.timeout);

        // 将signal添加到config中
        config.signal = controller.signal;

        // 请求层统一loading：请求中显示全局遮罩（覆盖401刷新重试全过程）
        if (loading && typeof window.showGlobalLoading === 'function') {
            window.showGlobalLoading('正在处理请求...', false);
        }

        try {
            const response = await fetch(url, config);
            
            // 检查认证状态
            if (response.status === 401) {
                console.log('⚠️ 收到401响应，尝试刷新token');
                // 尝试刷新token
                try {
                    const newToken = await this.refreshToken();
                    if (newToken) {
                        // 重新设置请求头
                        config.headers[this.auth.tokenHeader] = `Bearer ${newToken}`;
                        console.log('🔄 使用新token重新发送请求');
                        // 重新发送请求
                        const retryResponse = await fetch(url, config);
                        if (retryResponse.ok) {
                            const contentType = retryResponse.headers.get('content-type');
                            if (contentType && contentType.includes('application/json')) {
                                return await retryResponse.json();
                            } else {
                                return await retryResponse.text();
                            }
                        }
                    }
                } catch (refreshError) {
                    console.error('刷新token失败:', refreshError);
                }
                
                // 刷新失败，处理认证失败
                this.handleAuthFailure();
                throw new Error('认证失败，请重新登录');
            }
            
            // 检查权限不足状态 (403)
            if (response.status === 403) {
                console.log('🚫 收到403响应，权限不足');
                try {
                    const errorData = await response.json();
                    if (errorData && errorData.message) {
                        // 显示后端返回的详细权限错误信息
                        if (window.CommonUtils && window.CommonUtils.showError) {
                            window.CommonUtils.showError(errorData.message, 8000); // 显示8秒
                        } else {
                            alert(errorData.message);
                        }
                        throw new Error(errorData.message);
                    }
                } catch (parseError) {
                    // 如果无法解析JSON，使用默认错误信息
                    const errorMsg = '权限不足，无法访问该资源。请联系管理员分配相应权限。';
                    if (window.CommonUtils && window.CommonUtils.showError) {
                        window.CommonUtils.showError(errorMsg, 8000);
                    } else {
                        alert(errorMsg);
                    }
                    throw new Error(errorMsg);
                }
            }
            
            // 检查其他HTTP错误
            if (!response.ok) {
                throw new Error(`HTTP ${response.status}: ${response.statusText}`);
            }
            
            // 尝试解析JSON响应
            const contentType = response.headers.get('content-type');
            if (contentType && contentType.includes('application/json')) {
                return await response.json();
            } else {
                return await response.text();
            }
            
        } catch (error) {
            // 清除timeout
            clearTimeout(timeoutId);
            
            if (error.name === 'AbortError') {
                throw new Error(`请求超时，请检查网络连接或稍后重试 (超时时间: ${this.api.timeout}ms)`);
            }
            
            console.error('API请求失败:', error);
            throw error;
        } finally {
            // 确保清除timeout
            clearTimeout(timeoutId);
            // 请求层统一loading：无论成功失败都计数-1
            if (loading && typeof window.hideGlobalLoading === 'function') {
                window.hideGlobalLoading();
            }
        }
    },

    // GET请求
    async get(module, endpoint, params = {}) {
        let url = this.getApiUrl(module, endpoint);
        
        // 添加查询参数（过滤掉 null/undefined，避免发送字面量 "null"）
        const filtered = {};
        Object.entries(params).forEach(([k, v]) => {
            if (v !== null && v !== undefined && v !== '') filtered[k] = v;
        });
        if (Object.keys(filtered).length > 0) {
            const queryString = new URLSearchParams(filtered).toString();
            url += (url.includes('?') ? '&' : '?') + queryString;
        }
        
        return this.request(url, { method: 'GET' });
    },

    // POST请求
    async post(module, endpoint, data = {}) {
        const url = this.getApiUrl(module, endpoint);
        return this.request(url, {
            method: 'POST',
            body: JSON.stringify(data)
        });
    },

    // POST请求（返回二进制数据）
    async postBinary(module, endpoint, data = {}) {
        // 请求层统一loading
        if (typeof window.showGlobalLoading === 'function') {
            window.showGlobalLoading('正在处理请求...', false);
        }
        try {
            return await this._postBinary(module, endpoint, data);
        } finally {
            if (typeof window.hideGlobalLoading === 'function') {
                window.hideGlobalLoading();
            }
        }
    },

    async _postBinary(module, endpoint, data = {}) {
        const url = this.getApiUrl(module, endpoint);
        const headers = this.getAuthHeaders();
        headers['Content-Type'] = 'application/json';

        const response = await fetch(url, {
            method: 'POST',
            headers: headers,
            body: JSON.stringify(data)
        });

        if (response.status === 401) {
            console.log('⚠️ postBinary收到401响应，尝试刷新token');
            try {
                const newToken = await this.refreshToken();
                if (newToken) {
                    headers[this.auth.tokenHeader] = `Bearer ${newToken}`;
                    console.log('🔄 使用新token重新发送postBinary请求');
                    const retryResponse = await fetch(url, {
                        method: 'POST',
                        headers: headers,
                        body: JSON.stringify(data)
                    });
                    if (retryResponse.ok) {
                        return await retryResponse.blob();
                    }
                    if (retryResponse.status === 401) {
                        this.handleAuthFailure();
                        throw new Error('认证失败，请重新登录');
                    }
                    throw new Error(`HTTP ${retryResponse.status}: ${retryResponse.statusText}`);
                }
            } catch (refreshError) {
                console.error('刷新token失败:', refreshError);
            }
            this.handleAuthFailure();
            throw new Error('认证失败，请重新登录');
        }

        if (!response.ok) {
            throw new Error(`HTTP ${response.status}: ${response.statusText}`);
        }

        return await response.blob();
    },

    // PUT请求
    async put(module, endpoint, data = {}) {
        const url = this.getApiUrl(module, endpoint);
        return this.request(url, {
            method: 'PUT',
            body: JSON.stringify(data)
        });
    },

    // DELETE请求
    async delete(module, endpoint, params = {}) {
        let url = this.getApiUrl(module, endpoint);
        
        // 添加查询参数（过滤掉 null/undefined，避免发送字面量 "null"）
        const filtered = {};
        Object.entries(params).forEach(([k, v]) => {
            if (v !== null && v !== undefined && v !== '') filtered[k] = v;
        });
        if (Object.keys(filtered).length > 0) {
            const queryString = new URLSearchParams(filtered).toString();
            url += (url.includes('?') ? '&' : '?') + queryString;
        }
        
        return this.request(url, { method: 'DELETE' });
    },

    // 处理认证失败
    handleAuthFailure() {
        console.warn('认证失败，清除token并跳转到登录页');
        this.clearToken();
        this.clearRefreshToken();
        this.clearUsername();
        
        // 如果不在登录页面，则跳转
        if (!window.location.pathname.includes('/login.html')) {
            window.location.href = '/login.html';
        }
    },

    // 下载Blob文件
    downloadBlob(fileName, url) {
        const a = document.createElement('a');
        a.href = url;
        a.download = fileName;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
    },

    // 获取refresh token
    getRefreshToken() {
        return localStorage.getItem(this.auth.refreshTokenKey);
    },

    // 设置refresh token
    setRefreshToken(refreshToken) {
        localStorage.setItem(this.auth.refreshTokenKey, refreshToken);
    },

    // 清除refresh token
    clearRefreshToken() {
        localStorage.removeItem(this.auth.refreshTokenKey);
    },

    // 获取用户名
    getUsername() {
        return localStorage.getItem(this.auth.usernameKey);
    },

    // 设置用户名
    setUsername(username) {
        localStorage.setItem(this.auth.usernameKey, username);
    },

    // 清除用户名
    clearUsername() {
        localStorage.removeItem(this.auth.usernameKey);
    },

    // 检查是否已登录
    isLoggedIn() {
        return !!this.getToken();
    },

    // 验证当前token是否有效
    async validateToken() {
        if (!this.getToken()) {
            return false;
        }

        try {
            const response = await this.request(
                this.api.baseURL + this.endpoints.auth.verify,
                { method: 'GET', loading: false }
            );
            return response && response.success;
        } catch (error) {
            console.error('Token验证失败:', error);
            return false;
        }
    },

    // 刷新token
    async refreshToken() {
        const refreshToken = this.getRefreshToken();
        
        if (!refreshToken) {
            throw new Error('没有刷新token');
        }

        try {
            // 直接使用fetch，避免循环调用request方法
            const refreshUrl = this.api.baseURL + this.endpoints.auth.refresh;
            
            const response = await fetch(refreshUrl, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({ refreshToken })
            });

            if (response.ok) {
                const result = await response.json();
                
                if (result.success && result.data) {
                    this.setToken(result.data.token);
                    this.setRefreshToken(result.data.refreshToken);
                    console.log('🔄 Token刷新成功');
                    return result.data.token;
                } else {
                    throw new Error(result.message || '刷新token失败');
                }
            } else {
                throw new Error(`HTTP ${response.status}: ${response.statusText}`);
            }
        } catch (error) {
            console.error('刷新token失败:', error);
            this.handleAuthFailure();
            throw error;
        }
    },

    // 登录
    async login(username, password) {
        try {
            const response = await this.request(
                this.api.baseURL + this.endpoints.auth.login,
                {
                    method: 'POST',
                    body: JSON.stringify({ username, password }),
                    loading: false
                }
            );

            if (response.success && response.data) {
                this.setToken(response.data.token);
                this.setRefreshToken(response.data.refreshToken);
                this.setUsername(username);
                return response;
            } else {
                throw new Error(response.message || '登录失败');
            }
        } catch (error) {
            console.error('登录失败:', error);
            throw error;
        }
    },

    // 登出
    async logout() {
        try {
            if (this.getToken()) {
                await this.request(
                    this.api.baseURL + this.endpoints.auth.logout,
                    { method: 'POST', loading: false }
                );
            }
        } catch (error) {
            console.error('登出请求失败:', error);
        } finally {
            this.clearToken();
            this.clearRefreshToken();
            this.clearUsername();
            
            // 跳转到登录页
            if (!window.location.pathname.includes('/login.html')) {
                window.location.href = '/login.html';
            }
        }
    },

    // 文件上传请求
    async upload(module, endpoint, formData) {
        const url = this.getApiUrl(module, endpoint);
        const headers = this.getAuthHeaders();
        
        // 文件上传不能设置Content-Type，让浏览器自动设置
        delete headers['Content-Type'];

        // 请求层统一loading
        if (typeof window.showGlobalLoading === 'function') {
            window.showGlobalLoading('正在处理请求...', false);
        }

        try {
            const response = await fetch(url, {
                method: 'POST',
                headers: headers,
                body: formData
            });
            
            // 检查认证状态
            if (response.status === 401) {
                // 尝试刷新token
                try {
                    const newToken = await this.refreshToken();
                    if (newToken) {
                        // 重新设置请求头
                        headers[this.auth.tokenHeader] = `Bearer ${newToken}`;
                        // 重新发送请求
                        const retryResponse = await fetch(url, {
                            method: 'POST',
                            headers: headers,
                            body: formData
                        });
                        if (retryResponse.ok) {
                            const contentType = retryResponse.headers.get('content-type');
                            if (contentType && contentType.includes('application/json')) {
                                return await retryResponse.json();
                            } else {
                                return await retryResponse.text();
                            }
                        }
                    }
                } catch (refreshError) {
                    console.error('刷新token失败:', refreshError);
                }
                
                // 刷新失败，处理认证失败
                this.handleAuthFailure();
                throw new Error('认证失败，请重新登录');
            }
            
            // 检查权限不足状态 (403)
            if (response.status === 403) {
                console.log('🚫 收到403响应，权限不足');
                try {
                    const errorData = await response.json();
                    if (errorData && errorData.message) {
                        // 显示后端返回的详细权限错误信息
                        if (window.CommonUtils && window.CommonUtils.showError) {
                            window.CommonUtils.showError(errorData.message, 8000); // 显示8秒
                        } else {
                            alert(errorData.message);
                        }
                        throw new Error(errorData.message);
                    }
                } catch (parseError) {
                    // 如果无法解析JSON，使用默认错误信息
                    const errorMsg = '权限不足，无法访问该资源。请联系管理员分配相应权限。';
                    if (window.CommonUtils && window.CommonUtils.showError) {
                        window.CommonUtils.showError(errorMsg, 8000);
                    } else {
                        alert(errorMsg);
                    }
                    throw new Error(errorMsg);
                }
            }
            
            // 检查其他HTTP错误
            if (!response.ok) {
                throw new Error(`HTTP ${response.status}: ${response.statusText}`);
            }
            
            // 尝试解析JSON响应
            const contentType = response.headers.get('content-type');
            if (contentType && contentType.includes('application/json')) {
                return await response.json();
            } else {
                return await response.text();
            }
            
        } catch (error) {
            console.error('文件上传失败:', error);
            throw error;
        } finally {
            // 请求层统一loading：无论成功失败都计数-1
            if (typeof window.hideGlobalLoading === 'function') {
                window.hideGlobalLoading();
            }
        }
    },

    // 文件下载请求
    async download(module, endpoint, data, filename, useUrlParams = false) {
        let url = this.getApiUrl(module, endpoint);
        const headers = this.getAuthHeaders();

        // 请求层统一loading
        if (typeof window.showGlobalLoading === 'function') {
            window.showGlobalLoading('正在处理请求...', false);
        }

        try {
            let requestOptions = {
                method: 'POST',
                headers: headers
            };

            if (useUrlParams) {
                // 使用URL参数而不是JSON body
                if (Object.keys(data).length > 0) {
                    const queryString = new URLSearchParams(data).toString();
                    url += (url.includes('?') ? '&' : '?') + queryString;
                }
            } else {
                // 使用JSON body
                requestOptions.body = JSON.stringify(data);
            }

            const response = await fetch(url, requestOptions);
            
            // 检查认证状态
            if (response.status === 401) {
                this.handleAuthFailure();
                throw new Error('认证失败，请重新登录');
            }
            
            // 检查权限不足状态 (403)
            if (response.status === 403) {
                console.log('🚫 收到403响应，权限不足');
                try {
                    const errorData = await response.json();
                    if (errorData && errorData.message) {
                        // 显示后端返回的详细权限错误信息
                        if (window.CommonUtils && window.CommonUtils.showError) {
                            window.CommonUtils.showError(errorData.message, 8000); // 显示8秒
                        } else {
                            alert(errorData.message);
                        }
                        throw new Error(errorData.message);
                    }
                } catch (parseError) {
                    // 如果无法解析JSON，使用默认错误信息
                    const errorMsg = '权限不足，无法访问该资源。请联系管理员分配相应权限。';
                    if (window.CommonUtils && window.CommonUtils.showError) {
                        window.CommonUtils.showError(errorMsg, 8000);
                    } else {
                        alert(errorMsg);
                    }
                    throw new Error(errorMsg);
                }
            }
            
            // 检查其他HTTP错误
            if (!response.ok) {
                throw new Error(`HTTP ${response.status}: ${response.statusText}`);
            }
            
            // 获取文件名
            const contentDisposition = response.headers.get('Content-Disposition');
            let downloadFilename = filename || 'download.xlsx';
            if (contentDisposition) {
                const filenameMatch = contentDisposition.match(/filename="?([^"]+)"?/);
                if (filenameMatch) {
                    downloadFilename = filenameMatch[1];
                }
            }
            
            // 下载文件
            const blob = await response.blob();
            const downloadUrl = window.URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = downloadUrl;
            a.download = downloadFilename;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            window.URL.revokeObjectURL(downloadUrl);
            
            return { success: true, filename: downloadFilename };
            
        } catch (error) {
            console.error('文件下载失败:', error);
            throw error;
        } finally {
            // 请求层统一loading：无论成功失败都计数-1
            if (typeof window.hideGlobalLoading === 'function') {
                window.hideGlobalLoading();
            }
        }
    },
    
    // 获取token
    getToken() {
        if (this.auth.token) {
            return this.auth.token;
        }
        return localStorage.getItem(this.auth.tokenKey);
    },
    
    // 设置token
    setToken(token) {
        this.auth.token = token;
        localStorage.setItem(this.auth.tokenKey, token);
    },
    
    // 清除token
    clearToken() {
        this.auth.token = null;
        localStorage.removeItem(this.auth.tokenKey);
    },
    
    // 转换表单数据为后端格式
    transformFormData(formData, module = 'datasource') {
        const mapping = this.fieldMapping[module];
        if (!mapping) {
            console.error(`字段映射配置不存在: ${module}`);
            return formData;
        }
        
        const backendData = {};
        const extraParams = {};
        
        // 遍历字段映射
        Object.entries(mapping).forEach(([frontendField, backendField]) => {
            const value = formData[frontendField];
            if (value !== undefined && value !== null && value !== '') {
                if (backendField === 'extraParams') {
                    // 放入额外参数
                    extraParams[frontendField] = value;
                } else {
                    // 直接映射
                    backendData[backendField] = value;
                }
            }
        });
        
        // 如果有额外参数，转换为JSON字符串
        if (Object.keys(extraParams).length > 0) {
            backendData.extraParams = JSON.stringify(extraParams);
        }
        
        return backendData;
    },
    
    // 初始化配置
    init(config = {}) {
        // 合并用户配置
        if (config.api) {
            this.api = { ...this.api, ...config.api };
        }
        if (config.auth) {
            this.auth = { ...this.auth, ...config.auth };
        }
        if (config.endpoints) {
            this.endpoints = { ...this.endpoints, ...config.endpoints };
        }
        
        // 初始化日志已静默
    }
};

// 默认初始化
window.AppConfig.init();
