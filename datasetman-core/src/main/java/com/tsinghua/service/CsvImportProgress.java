package com.tsinghua.service;

/**
 * CSV 导入进度回调。
 *
 * <p>IGinX 的 LOAD DATA 由客户端按 1MB 分块 uploadFileChunk 后再 executeLoadCSV，
 * 百万顶点/千万边量级会有近千次同步 RPC，耗时可达数十分钟。通过该回调把字节进度
 * 逐层透传到导入任务状态，供前端轮询展示，避免一个长时间无反馈的同步 HTTP 请求。</p>
 */
@FunctionalInterface
public interface CsvImportProgress {

    /**
     * @param stage     当前阶段描述
     * @param doneBytes 已完成字节数
     * @param totalBytes 总字节数（<=0 表示无法量化）
     */
    void update(String stage, long doneBytes, long totalBytes);
}
