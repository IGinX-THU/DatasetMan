/**
 * 知识图谱上传组件（弹窗形式，参考模型/算法上传的交互）
 * - 弹窗展示，不占用工作区
 * - 节点/边文件支持点击选择或拖拽上传（.csv，文件名不限）
 * - 采用浏览器分片上传：按 CHUNK_SIZE 切片流式 POST，服务端落盘合并后 LOAD DATA，
 *   浏览器不读取整文件、不做 Base64，百万顶点/千万边也不会撑爆页面
 * - 图谱名称实时存在检测
 * - 上传成功后派发 knowledge-graph-uploaded 事件（main.js刷新右侧知识图谱面板）
 */
class KnowledgeGraphUpload extends HTMLElement {
    // 单片大小 32MB：741MB 边文件约 23 片，浏览器内存仍恒定（后端单片上限 64MB）
    static get CHUNK_SIZE() { return 32 * 1024 * 1024; }
    // 并行上传分片数：4 路并发，兼顾速度与连接数
    static get PARALLEL_UPLOADS() { return 4; }

    constructor() {
        super();
        this.nameExists = false;
        this._isSubmitting = false;
        this._nameCheckTimer = null;
        this.pendingNodesFile = null;
        this.pendingEdgesFile = null;
        this.attachShadow({ mode: 'open' });
    }

    connectedCallback() {
        this.render();
        this.initEventListeners();
    }

    render() {
        this.shadowRoot.innerHTML = `
            <style>
                :host {
                    display: none;
                    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif;
                }

                /* 弹窗遮罩 */
                .modal-overlay {
                    display: none;
                    position: fixed;
                    inset: 0;
                    background: rgba(15, 23, 42, 0.35);
                    align-items: center;
                    justify-content: center;
                    z-index: 2000;
                }

                :host([show]) .modal-overlay {
                    display: flex;
                }

                .modal {
                    background: white;
                    border-radius: 8px;
                    width: 95%;
                    max-width: 640px;
                    max-height: 90vh;
                    overflow-y: auto;
                    box-shadow: 0 12px 32px rgba(15, 23, 42, 0.2);
                    position: relative;
                }

                /* 上传进度遮罩：读取/传输阶段覆盖弹窗，防止误操作并展示进度 */
                .upload-progress {
                    display: none;
                    position: absolute;
                    inset: 0;
                    z-index: 10;
                    background: rgba(255, 255, 255, 0.88);
                    flex-direction: column;
                    align-items: center;
                    justify-content: center;
                    gap: 12px;
                    border-radius: 8px;
                }

                .progress-bar {
                    width: 60%;
                    height: 8px;
                    border-radius: 4px;
                    background: #e5eaf2;
                    overflow: hidden;
                }

                .progress-fill {
                    height: 100%;
                    border-radius: 4px;
                    background: linear-gradient(90deg, #4c89ff, #7b5cf0);
                    transition: width 0.2s ease;
                }

                .progress-fill.indeterminate {
                    width: 100%;
                    background: linear-gradient(90deg, #4c89ff 25%, #7b5cf0 50%, #4c89ff 75%);
                    background-size: 200% 100%;
                    animation: kg-progress-slide 1.2s linear infinite;
                }

                @keyframes kg-progress-slide {
                    0% { background-position: 100% 0; }
                    100% { background-position: -100% 0; }
                }

                .progress-text {
                    font-size: 12px;
                    color: #5f6b7a;
                }

                .modal-header {
                    display: flex;
                    justify-content: space-between;
                    align-items: center;
                    padding: 12px 16px;
                    border-bottom: 1px solid #e2e6ef;
                }

                .modal-title {
                    font-size: 14px;
                    font-weight: 500;
                    color: #1f2329;
                    margin: 0;
                }

                .modal-close {
                    border: none;
                    background: transparent;
                    font-size: 18px;
                    cursor: pointer;
                    color: #8c8c8c;
                    padding: 0;
                    width: 24px;
                    height: 24px;
                    display: flex;
                    align-items: center;
                    justify-content: center;
                    border-radius: 4px;
                }

                .modal-close:hover {
                    background: #f5f5f5;
                    color: #595959;
                }

                .modal-body {
                    padding: 16px;
                }

                .modal-footer {
                    padding: 12px 16px 16px;
                    display: flex;
                    justify-content: flex-end;
                    gap: 8px;
                }

                .modal-btn {
                    padding: 6px 14px;
                    border-radius: 4px;
                    border: 1px solid #e2e6ef;
                    background: white;
                    cursor: pointer;
                    font-size: 12px;
                    transition: all 0.2s;
                }

                .modal-btn:hover {
                    border-color: #4c89ff;
                    color: #4c89ff;
                }

                .modal-btn.primary {
                    background: #4c89ff;
                    color: #fff;
                    border-color: #4c89ff;
                }

                .modal-btn.primary:hover {
                    background: #3d7bf7;
                }

                .modal-btn.primary:disabled {
                    opacity: 0.55;
                    cursor: not-allowed;
                }

                .modal-form {
                    display: flex;
                    flex-direction: column;
                    gap: 16px;
                }

                .modal-form-row {
                    display: flex;
                    align-items: flex-start;
                    gap: 12px;
                }

                .modal-label {
                    min-width: 80px;
                    color: #5f6b7a;
                    font-size: 12px;
                    padding-top: 8px;
                }

                .modal-input-wrapper {
                    flex: 1;
                    display: flex;
                    flex-direction: column;
                    gap: 6px;
                }

                .modal-input {
                    width: 100%;
                    border: 1px solid #e2e6ef;
                    border-radius: 4px;
                    padding: 8px 12px;
                    font-size: 13px;
                    background: #fafbff;
                    transition: all 0.2s;
                    box-sizing: border-box;
                }

                .modal-input:focus {
                    border-color: #4c89ff;
                    outline: none;
                    background: white;
                }

                .modal-input.name-conflict {
                    border-color: #ff4d4f;
                    background: #fff2f0;
                }

                .name-check-hint {
                    font-size: 11px;
                    line-height: 1.5;
                    display: none;
                }

                .name-check-hint.ok { display: block; color: #52c41a; }
                .name-check-hint.conflict { display: block; color: #ff4d4f; }
                .name-check-hint.checking { display: block; color: #1890ff; }

                /* 拖拽上传区域（参考模型上传的file-upload-area） */
                .file-upload-area {
                    border: 2px dashed #d1d5db;
                    border-radius: 6px;
                    padding: 14px 16px;
                    text-align: center;
                    cursor: pointer;
                    transition: all 0.2s;
                    background: #fafbff;
                }

                .file-upload-area:hover,
                .file-upload-area.dragover {
                    border-color: #4c89ff;
                    background: #f0f5ff;
                }

                .upload-icon {
                    font-size: 22px;
                    line-height: 1;
                    margin-bottom: 4px;
                }

                .upload-text {
                    font-size: 12px;
                    color: #5f6b7a;
                }

                .upload-text em {
                    color: #4c89ff;
                    font-style: normal;
                }

                .file-hint {
                    font-size: 11px;
                    color: #8c8c8c;
                    line-height: 1.6;
                    text-align: left;
                }

                /* 已选文件行 */
                .file-chip {
                    display: none;
                    align-items: center;
                    gap: 8px;
                    padding: 6px 10px;
                    background: #f0f9ff;
                    border: 1px solid #bae6fd;
                    border-radius: 4px;
                    font-size: 12px;
                    color: #0284c7;
                }

                .file-chip.visible {
                    display: flex;
                }

                .file-chip .file-chip-name {
                    flex: 1;
                    overflow: hidden;
                    text-overflow: ellipsis;
                    white-space: nowrap;
                }

                .file-chip .file-chip-remove {
                    border: none;
                    background: transparent;
                    color: #ef4444;
                    cursor: pointer;
                    font-size: 14px;
                    line-height: 1;
                    padding: 0 2px;
                }

                /* 拖入文件后的读取进度动画 */
                .reading-progress {
                    display: none;
                    margin-top: 8px;
                }

                .reading-progress.visible {
                    display: block;
                }

                .reading-bar {
                    width: 80%;
                    height: 6px;
                    margin: 0 auto 4px;
                    border-radius: 3px;
                    background: #dbe4f0;
                    overflow: hidden;
                }

                .reading-fill {
                    height: 100%;
                    border-radius: 3px;
                    background: linear-gradient(90deg, #4c89ff, #7b5cf0);
                    transition: width 0.15s ease;
                }

                .reading-text {
                    font-size: 11px;
                    color: #4c89ff;
                }
            </style>

            <div class="modal-overlay" id="modalOverlay">
                <div class="modal">
                    <div class="modal-header">
                        <h4 class="modal-title">构建知识图谱</h4>
                        <button class="modal-close" id="closeBtn">&times;</button>
                    </div>

                    <div class="modal-body">
                        <form class="modal-form" id="graphForm">
                            <div class="modal-form-row">
                                <label class="modal-label">图谱名称 <span style="color: #ff4d4f;">*</span></label>
                                <div class="modal-input-wrapper">
                                    <input type="text" class="modal-input" id="graphName" placeholder="请输入图谱名称" maxlength="50">
                                    <div class="name-check-hint" id="nameCheckHint"></div>
                                </div>
                            </div>

                            <div class="modal-form-row">
                                <label class="modal-label">描述</label>
                                <div class="modal-input-wrapper">
                                    <input type="text" class="modal-input" id="graphDesc" placeholder="请输入描述信息（可选）" maxlength="200">
                                </div>
                            </div>

                            <div class="modal-form-row">
                                <label class="modal-label">节点数据 <span style="color: #ff4d4f;">*</span></label>
                                <div class="modal-input-wrapper">
                                    <div class="file-upload-area" id="nodesDropArea">
                                        <div class="upload-icon" id="nodesUploadIcon">📄</div>
                                        <div class="upload-text" id="nodesUploadText">点击选择或<em>拖拽</em>.csv文件到此处</div>
                                        <div class="reading-progress" id="nodesReadingProgress">
                                            <div class="reading-bar"><div class="reading-fill" id="nodesReadingFill"></div></div>
                                            <div class="reading-text" id="nodesReadingText">正在读取 0%</div>
                                        </div>
                                    </div>
                                    <input type="file" id="nodesFileInput" accept=".csv" style="display: none;">
                                    <div class="file-chip" id="nodesFileChip">
                                        <span class="file-chip-name" id="nodesFileName"></span>
                                        <button type="button" class="file-chip-remove" id="nodesFileRemove" title="移除文件">&times;</button>
                                    </div>
                                    <div class="file-hint">仅支持 .csv 文件，文件名不限；需含节点id列（如 :ID / id），可含 :LABEL 列作为节点标签，其余列作为节点属性</div>
                                </div>
                            </div>

                            <div class="modal-form-row">
                                <label class="modal-label">边数据 <span style="color: #ff4d4f;">*</span></label>
                                <div class="modal-input-wrapper">
                                    <div class="file-upload-area" id="edgesDropArea">
                                        <div class="upload-icon" id="edgesUploadIcon">🔗</div>
                                        <div class="upload-text" id="edgesUploadText">点击选择或<em>拖拽</em>.csv文件到此处</div>
                                        <div class="reading-progress" id="edgesReadingProgress">
                                            <div class="reading-bar"><div class="reading-fill" id="edgesReadingFill"></div></div>
                                            <div class="reading-text" id="edgesReadingText">正在读取 0%</div>
                                        </div>
                                    </div>
                                    <input type="file" id="edgesFileInput" accept=".csv" style="display: none;">
                                    <div class="file-chip" id="edgesFileChip">
                                        <span class="file-chip-name" id="edgesFileName"></span>
                                        <button type="button" class="file-chip-remove" id="edgesFileRemove" title="移除文件">&times;</button>
                                    </div>
                                    <div class="file-hint">仅支持 .csv 文件，文件名不限；需含起点/终点列（如 :START_ID / :END_ID），可含 :TYPE 列作为边类型，其余列作为边属性</div>
                                </div>
                            </div>

                            <div class="modal-form-row">
                                <label class="modal-label">导入选项</label>
                                <div class="modal-input-wrapper">
                                    <div class="path-options" style="display: flex; flex-wrap: wrap; gap: 14px; font-size: 12px; color: #5f6b7a;">
                                        <label style="display: flex; align-items: center; gap: 4px; cursor: pointer;"><input type="checkbox" id="skipEndpointCheck" checked> 跳过端点完整性校验（大图建议勾选）</label>
                                        <label style="display: flex; align-items: center; gap: 4px; cursor: pointer;"><input type="checkbox" id="cleanBefore" checked> 导入前清理该图谱旧数据（失败重试时必勾，避免脏数据翻倍）</label>
                                    </div>
                                </div>
                            </div>
                        </form>
                    </div>

                    <div class="modal-footer">
                        <button type="button" class="modal-btn" id="cancelBtn">取消</button>
                        <button type="button" class="modal-btn primary" id="submitBtn">构建</button>
                    </div>

                    <!-- 上传进度遮罩 -->
                    <div class="upload-progress" id="uploadProgress">
                        <div class="progress-bar">
                            <div class="progress-fill indeterminate" id="progressFill"></div>
                        </div>
                        <div class="progress-text" id="progressText">正在读取文件...</div>
                    </div>
                </div>
            </div>
        `;
    }

    initEventListeners() {
        const $ = (id) => this.shadowRoot.querySelector(id);
        const closeBtn = $('#closeBtn');
        const cancelBtn = $('#cancelBtn');
        const submitBtn = $('#submitBtn');
        const graphNameInput = $('#graphName');

        if (closeBtn) closeBtn.addEventListener('click', () => this.hide());
        if (cancelBtn) cancelBtn.addEventListener('click', () => this.hide());
        if (submitBtn) submitBtn.addEventListener('click', () => this.handleSubmit());
        // 点击遮罩不关闭弹窗，避免误触丢失已填写内容

        // 名称失焦时做重名校验（避免每键入都触发接口）
        if (graphNameInput) {
            graphNameInput.addEventListener('blur', () => {
                clearTimeout(this._nameCheckTimer);
                const value = graphNameInput.value.trim();
                if (!value) {
                    this.nameExists = false;
                    this.updateNameHint('', '');
                    return;
                }
                this.checkNameExists(value);
            });
            // 输入时即时清空之前的冲突提示，避免残留
            graphNameInput.addEventListener('input', () => {
                this.nameExists = false;
                this.updateNameHint('', '');
            });
        }

        // 节点文件：点击选择 + 拖拽上传
        this.bindDropArea('#nodesDropArea', '#nodesFileInput', 'nodes');
        this.bindDropArea('#edgesDropArea', '#edgesFileInput', 'edges');

        // 已选文件的移除按钮
        $('#nodesFileRemove')?.addEventListener('click', () => this.removeFile('nodes'));
        $('#edgesFileRemove')?.addEventListener('click', () => this.removeFile('edges'));
    }

    /**
     * 绑定拖拽上传区域：点击打开文件选择，dragover/dragleave高亮，drop取文件
     */
    bindDropArea(areaSelector, inputSelector, type) {
        const area = this.shadowRoot.querySelector(areaSelector);
        const input = this.shadowRoot.querySelector(inputSelector);
        if (!area || !input) return;

        area.addEventListener('click', () => input.click());
        input.addEventListener('change', (e) => {
            const file = e.target.files && e.target.files[0];
            if (file) this.handleFileSelect(file, type);
            input.value = '';
        });

        area.addEventListener('dragover', (e) => {
            e.preventDefault();
            area.classList.add('dragover');
        });
        area.addEventListener('dragleave', (e) => {
            e.preventDefault();
            area.classList.remove('dragover');
        });
        area.addEventListener('drop', (e) => {
            e.preventDefault();
            area.classList.remove('dragover');
            const files = e.dataTransfer.files;
            if (files.length > 0) {
                this.handleFileSelect(files[0], type);
            }
        });
    }

    show() {
        this.resetForm();
        this.style.display = 'block';
        this.setAttribute('show', '');
    }

    hide() {
        this.style.display = 'none';
        this.removeAttribute('show');
    }

    resetForm() {
        const $ = (id) => this.shadowRoot.querySelector(id);
        const nameInput = $('#graphName');
        if (nameInput) nameInput.value = '';
        const descInput = $('#graphDesc');
        if (descInput) descInput.value = '';
        this.pendingNodesFile = null;
        this.pendingEdgesFile = null;
        this.nameExists = false;
        const skipCheck = $('#skipEndpointCheck');
        const cleanBefore = $('#cleanBefore');
        if (skipCheck) skipCheck.checked = true;
        if (cleanBefore) cleanBefore.checked = true;
        this.updateNameHint('', '');
        this.updateFileChip('nodes');
        this.updateFileChip('edges');
    }

    removeFile(type) {
        if (type === 'nodes') {
            this.pendingNodesFile = null;
        } else {
            this.pendingEdgesFile = null;
        }
        this.updateFileChip(type);
    }

    async checkNameExists(name, force = false) {
        const nameInput = this.shadowRoot.querySelector('#graphName');
        if (!name) {
            this.nameExists = false;
            this.updateNameHint('', '');
            return false;
        }
        this.updateNameHint('checking', '正在检测名称...');
        try {
            const result = await window.AppConfig.get('knowledgeGraph', 'validate-name', { name });
            // 非强制校验时，输入已变化则丢弃过期结果
            const currentValue = (nameInput.value ?? '').trim();
            if (!force && currentValue !== name) return false;
            if (result.code === 200 && result.data !== undefined && result.data !== null) {
                this.nameExists = !!result.data;
                this.updateNameHint(this.nameExists ? 'conflict' : 'ok',
                    this.nameExists ? `图谱名称「${name}」已存在，请更换名称` : `图谱名称「${name}」可用`);
            } else {
                this.nameExists = false;
                this.updateNameHint('', '');
            }
        } catch (error) {
            console.error('检测图谱名称失败:', error);
            this.nameExists = false;
            this.updateNameHint('', '');
        }
        return this.nameExists;
    }

    updateNameHint(state, text) {
        const hint = this.shadowRoot.querySelector('#nameCheckHint');
        const nameInput = this.shadowRoot.querySelector('#graphName');
        if (hint) {
            hint.className = 'name-check-hint' + (state ? ' ' + state : '');
            hint.textContent = text || '';
        }
        if (nameInput) {
            nameInput.classList.toggle('name-conflict', state === 'conflict');
        }
    }

    handleFileSelect(file, type) {
        // 文件名不限，仅要求 .csv 扩展名
        if (!/\.csv$/i.test(file.name)) {
            this.showMessage('仅支持 .csv 文件', 'error');
            return;
        }
        // 只记录 File 引用，不在选文件/拖拽时读取内容（真正上传时按 16MB 切片流式 POST）
        if (type === 'nodes') {
            this.pendingNodesFile = file;
        } else {
            this.pendingEdgesFile = file;
        }
        this.updateFileChip(type);
    }

    updateFileChip(type) {
        const file = type === 'nodes' ? this.pendingNodesFile : this.pendingEdgesFile;
        const chip = this.shadowRoot.querySelector('#' + type + 'FileChip');
        const area = this.shadowRoot.querySelector('#' + type + 'DropArea');
        const reading = this.shadowRoot.querySelector('#' + type + 'ReadingProgress');
        const icon = this.shadowRoot.querySelector('#' + type + 'UploadIcon');
        const text = this.shadowRoot.querySelector('#' + type + 'UploadText');
        if (!chip || !area || !reading) return;
        if (file) {
            // 已选文件：显示文件条（内容在提交时分片上传，此处不读文件）
            chip.classList.add('visible');
            this.shadowRoot.querySelector('#' + type + 'FileName').textContent =
                `${file.name}（${this.formatSize(file.size)}）`;
            area.style.display = 'none';
            reading.classList.remove('visible');
            if (icon) icon.style.display = '';
            if (text) text.style.display = '';
        } else {
            // 空态：默认拖拽区
            chip.classList.remove('visible');
            area.style.display = '';
            reading.classList.remove('visible');
            if (icon) icon.style.display = '';
            if (text) text.style.display = '';
        }
    }

    async handleSubmit() {
        const nameEl = this.shadowRoot.querySelector('#graphName');
        const descEl = this.shadowRoot.querySelector('#graphDesc');
        const name = (nameEl?.value ?? '').trim();
        const description = (descEl?.value ?? '').trim();

        if (!name) {
            this.showMessage('请输入图谱名称', 'error');
            return;
        }
        // 提交前强制做一次重名校验（应对用户输入完直接点提交未触发 blur 的场景）
        const exists = await this.checkNameExists(name, true);
        if (exists) {
            this.showMessage(`图谱名称「${name}」已存在，请更换名称`, 'error');
            return;
        }
        if (!this.pendingNodesFile) {
            this.showMessage('请选择节点数据文件', 'error');
            return;
        }
        if (!this.pendingEdgesFile) {
            this.showMessage('请选择边数据文件', 'error');
            return;
        }
        if (this._isSubmitting) return;

        this._isSubmitting = true;
        const submitBtn = this.shadowRoot.querySelector('#submitBtn');
        submitBtn.disabled = true;
        submitBtn.textContent = '构建中...';

        // 生成本次上传会话ID（后端白名单校验：字母数字下划线横线，8-64位）
        const uploadId = 'kg_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 12);
        const skipEndpointCheck = !!this.shadowRoot.querySelector('#skipEndpointCheck')?.checked;
        const cleanBefore = !!this.shadowRoot.querySelector('#cleanBefore')?.checked;
        const nodesFile = this.pendingNodesFile;
        const edgesFile = this.pendingEdgesFile;
        const chunkUrl = window.AppConfig.getApiUrl('knowledgeGraph', 'uploadChunk');
        const importUrl = window.AppConfig.getApiUrl('knowledgeGraph', 'importChunks');

        try {
            // 总量按字节计算，两个文件合计进度
            const totalBytes = nodesFile.size + edgesFile.size;
            let uploadedBytes = 0;
            const onChunkProgress = (delta) => {
                uploadedBytes += delta;
                this.showProgress('正在上传文件...', totalBytes ? uploadedBytes / totalBytes : 0, false);
            };

            this.showProgress('正在上传文件...', 0, false);
            const nodesTotal = await this.uploadFileInChunks(chunkUrl, uploadId, 'nodes', nodesFile, onChunkProgress);
            const edgesTotal = await this.uploadFileInChunks(chunkUrl, uploadId, 'edges', edgesFile, onChunkProgress);

            // 分片全部落盘：提交异步导入任务，立即返回 taskId（不再用几十分钟的同步长连接）
            this.showProgress('正在启动服务端导入任务...', null, true);
            const startResult = await this.postJson(importUrl, {
                name,
                description,
                uploadId,
                nodesFileName: nodesFile.name,
                edgesFileName: edgesFile.name,
                nodesTotal,
                edgesTotal,
                skipEndpointCheck,
                cleanBefore
            }, 60 * 1000);
            if (!startResult || !(startResult.code === 200 || startResult.success) || !startResult.data?.taskId) {
                throw new Error(startResult?.message || '启动导入任务失败');
            }

            // 轮询真实进度：阶段文案 + 百分比 + 已用时，关闭弹窗也不影响服务端导入
            const status = await this.pollImportStatus(startResult.data.taskId);
            this.showProgress('导入完成', null, true);
            const graph = (status && status.result) || {};
            this.showMessage(`知识图谱「${name}」构建成功！已入库节点 ${this.formatCount(graph.nodeCount)} 个、边 ${this.formatCount(graph.edgeCount)} 条`, 'success');
            // 通知main.js刷新知识图谱树并打开详情页
            document.dispatchEvent(new CustomEvent('knowledge-graph-uploaded', {
                detail: { name, graph }
            }));
            this.hide();
        } catch (error) {
            console.error('构建知识图谱失败:', error);
            this.showMessage('构建失败: ' + error.message, 'error');
        } finally {
            this.hideProgress();
            submitBtn.disabled = false;
            submitBtn.textContent = '构建';
            this._isSubmitting = false;
        }
    }

    /**
     * 将单个文件按 CHUNK_SIZE 切片并行上传（worker 池），返回分片总数。
     * 每片用 Blob.slice 得到（不读进内存），以 multipart/form-data 上传；
     * 服务端按 chunkIndex 落盘为独立文件，天然支持乱序到达。
     * onProgress(deltaBytes) 在每片成功后回调，用于聚合进度。
     */
    async uploadFileInChunks(url, uploadId, fileType, file, onProgress) {
        const chunkSize = KnowledgeGraphUpload.CHUNK_SIZE;
        const total = Math.max(1, Math.ceil(file.size / chunkSize));
        const parallelism = Math.max(1, Math.min(KnowledgeGraphUpload.PARALLEL_UPLOADS, total));
        let nextIndex = 0;
        let firstError = null;

        const uploadOne = async () => {
            while (nextIndex < total && !firstError) {
                const index = nextIndex++;
                const start = index * chunkSize;
                const end = Math.min(start + chunkSize, file.size);
                const blob = file.slice(start, end);
                const form = new FormData();
                form.append('uploadId', uploadId);
                form.append('fileType', fileType);
                form.append('chunkIndex', String(index));
                form.append('chunk', blob, 'chunk-' + index + '.part');
                try {
                    await this.postFormWithProgress(url, form, () => {}, 10 * 60 * 1000);
                    if (onProgress) onProgress(end - start);
                } catch (e) {
                    // 记录首个错误，停止继续派发新分片
                    if (!firstError) firstError = e;
                }
            }
        };

        const workers = [];
        for (let i = 0; i < parallelism; i++) workers.push(uploadOne());
        await Promise.all(workers);
        if (firstError) throw firstError;
        return total;
    }

    /** 发送 JSON 请求（用于合并导入），带鉴权与超时 */
    postJson(url, bodyObj, timeout) {
        return new Promise((resolve, reject) => {
            const xhr = new XMLHttpRequest();
            xhr.open('POST', url);
            xhr.setRequestHeader('Content-Type', 'application/json');
            const token = window.AppConfig.getToken();
            if (token) xhr.setRequestHeader('Authorization', 'Bearer ' + token);
            if (timeout) xhr.timeout = timeout;
            xhr.onload = () => {
                if (xhr.status === 401) {
                    window.AppConfig.handleAuthFailure();
                    reject(new Error('认证失败，请重新登录'));
                    return;
                }
                try {
                    resolve(JSON.parse(xhr.responseText));
                } catch (err) {
                    reject(new Error(`HTTP ${xhr.status}: 响应解析失败`));
                }
            };
            xhr.onerror = () => reject(new Error('网络错误，请检查连接'));
            xhr.ontimeout = () => reject(new Error('请求超时，请稍后重试'));
            xhr.send(JSON.stringify(bodyObj));
        });
    }

    /** 发送 GET 请求（用于轮询导入进度），带鉴权与超时 */
    getJson(url, timeout) {
        return new Promise((resolve, reject) => {
            const xhr = new XMLHttpRequest();
            xhr.open('GET', url);
            const token = window.AppConfig.getToken();
            if (token) xhr.setRequestHeader('Authorization', 'Bearer ' + token);
            if (timeout) xhr.timeout = timeout;
            xhr.onload = () => {
                if (xhr.status === 401) {
                    window.AppConfig.handleAuthFailure();
                    reject(new Error('认证失败，请重新登录'));
                    return;
                }
                try {
                    resolve(JSON.parse(xhr.responseText));
                } catch (err) {
                    reject(new Error(`HTTP ${xhr.status}: 响应解析失败`));
                }
            };
            xhr.onerror = () => reject(new Error('查询导入进度失败，请检查连接'));
            xhr.ontimeout = () => reject(new Error('查询导入进度超时'));
            xhr.send();
        });
    }

    /**
     * 轮询异步导入任务状态，直到成功 / 失败 / 超时。
     * 单次查询失败只做有限重试：服务端任务在后台独立运行，不能因短暂网络抖动误判为导入失败。
     */
    async pollImportStatus(taskId) {
        // 兼容浏览器缓存的旧 app-config.js（无 importStatus 配置项）：
        // getApiUrl 对未知端点会拼出无效 URL，这里显式推导，保证轮询一定打到正确接口
        const ep = window.AppConfig.endpoints?.knowledgeGraph || {};
        const statusUrl = ep.importStatus
            ? window.AppConfig.getApiUrl('knowledgeGraph', 'importStatus')
            : (window.AppConfig.api.baseURL || '') + '/api/knowledge-graph/import-status';
        const url = statusUrl + '?taskId=' + encodeURIComponent(taskId);
        const started = Date.now();
        const MAX_WAIT = 4 * 60 * 60 * 1000;
        let failures = 0;

        while (true) {
            let res;
            try {
                res = await this.getJson(url, 30000);
                failures = 0;
            } catch (e) {
                failures++;
                if (failures >= 5) throw e;
                this.showProgress(`进度查询重试中（${failures}/5），服务端导入仍在继续...`, null, true);
                await new Promise(r => setTimeout(r, 1000));
                continue;
            }
            if (!(res.code === 200 || res.success)) {
                throw new Error(res.message || '查询导入进度失败');
            }
            const st = res.data || {};
            if (st.status === 'FAILED') {
                throw new Error(st.message || '服务端导入失败');
            }
            if (st.status === 'SUCCESS') {
                return st;
            }
            const elapsed = Math.round((Date.now() - started) / 1000);
            const timeText = elapsed >= 60
                ? `${Math.floor(elapsed / 60)}分${elapsed % 60}秒`
                : `${elapsed}秒`;
            const text = `${st.stage || '服务端导入中'}（已用时 ${timeText}）`;
            if (st.totalBytes > 0) {
                this.showProgress(text, Math.min(1, st.doneBytes / st.totalBytes), false);
            } else {
                this.showProgress(text, null, true);
            }
            if (Date.now() - started > MAX_WAIT) {
                throw new Error('导入超时，请到服务端日志确认任务状态');
            }
            await new Promise(r => setTimeout(r, 1000));
        }
    }

    /** 发送单个分片（multipart），带鉴权、超时与单片传输进度 */
    postFormWithProgress(url, formData, onProgress, timeout) {
        return new Promise((resolve, reject) => {
            const xhr = new XMLHttpRequest();
            xhr.open('POST', url);
            const token = window.AppConfig.getToken();
            if (token) xhr.setRequestHeader('Authorization', 'Bearer ' + token);
            if (timeout) xhr.timeout = timeout;
            xhr.upload.onprogress = (e) => {
                if (e.lengthComputable && onProgress) onProgress(e.loaded / e.total);
            };
            xhr.onload = () => {
                if (xhr.status === 401) {
                    window.AppConfig.handleAuthFailure();
                    reject(new Error('认证失败，请重新登录'));
                    return;
                }
                if (xhr.status < 200 || xhr.status >= 300) {
                    reject(new Error(`上传分片失败 (HTTP ${xhr.status})`));
                    return;
                }
                try {
                    resolve(JSON.parse(xhr.responseText));
                } catch (err) {
                    reject(new Error(`HTTP ${xhr.status}: 响应解析失败`));
                }
            };
            xhr.onerror = () => reject(new Error('网络错误，请检查连接'));
            xhr.ontimeout = () => reject(new Error('分片上传超时，请稍后重试'));
            xhr.send(formData);
        });
    }

    /**
     * 进度动画：ratio为null时显示不定态流光动画，否则显示确定百分比
     */
    showProgress(text, ratio, indeterminate) {
        const overlay = this.shadowRoot.querySelector('#uploadProgress');
        if (!overlay) return;
        overlay.style.display = 'flex';
        const textEl = this.shadowRoot.querySelector('#progressText');
        if (textEl) {
            textEl.textContent = indeterminate || ratio === null
                ? text
                : `${text} ${Math.round(ratio * 100)}%`;
        }
        const fill = this.shadowRoot.querySelector('#progressFill');
        const bar = this.shadowRoot.querySelector('.progress-bar');
        if (fill && bar) {
            if (indeterminate || ratio === null) {
                fill.classList.add('indeterminate');
                fill.style.width = '100%';
            } else {
                fill.classList.remove('indeterminate');
                fill.style.width = Math.max(2, Math.round(ratio * 100)) + '%';
            }
        }
    }

    hideProgress() {
        const overlay = this.shadowRoot.querySelector('#uploadProgress');
        if (overlay) overlay.style.display = 'none';
    }

    showMessage(message, type = 'success') {
        if (window.CommonUtils && window.CommonUtils.showToast) {
            window.CommonUtils.showToast(message, type);
        } else {
            console.log(`${type}: ${message}`);
        }
    }

    formatCount(count) {
        if (count === null || count === undefined) return '0';
        return Number(count).toLocaleString('zh-CN');
    }

    formatSize(bytes) {
        if (!bytes && bytes !== 0) return '';
        if (bytes < 1024) return bytes + 'B';
        if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + 'KB';
        return (bytes / 1024 / 1024).toFixed(1) + 'MB';
    }
}

customElements.define('knowledge-graph-upload', KnowledgeGraphUpload);
