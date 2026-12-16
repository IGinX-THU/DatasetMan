package com.tsinghua.dto;

import com.tsinghua.entity.KnowledgeGraphEntity;
import io.swagger.annotations.ApiModelProperty;
import lombok.Getter;
import lombok.Setter;

/**
 * 异步分片导入任务状态。前端提交 /import-chunks 后立即拿到 taskId，
 * 再轮询 /import-status 获取真实进度，避免同步等待导致的"请耐心等待"无反馈。
 *
 * <p>字段用 volatile：后台导入线程写、HTTP 轮询线程读，保证跨线程可见性。</p>
 */
@Getter
@Setter
public class GraphImportTaskStatus {

    public static final String RUNNING = "RUNNING";
    public static final String SUCCESS = "SUCCESS";
    public static final String FAILED = "FAILED";

    @ApiModelProperty("任务ID")
    private volatile String taskId;

    @ApiModelProperty("RUNNING / SUCCESS / FAILED")
    private volatile String status;

    @ApiModelProperty("当前阶段描述")
    private volatile String stage;

    @ApiModelProperty("已完成字节数")
    private volatile long doneBytes;

    @ApiModelProperty("总字节数（0 表示该阶段无法量化）")
    private volatile long totalBytes;

    @ApiModelProperty("完成百分比 0-100")
    private volatile int percent;

    @ApiModelProperty("提示或错误信息")
    private volatile String message;

    @ApiModelProperty("开始时间戳")
    private volatile long startTime;

    @ApiModelProperty("结束时间戳")
    private volatile long endTime;

    @ApiModelProperty("成功时返回的图谱元信息")
    private volatile KnowledgeGraphEntity result;
}
