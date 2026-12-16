package com.tsinghua.dto;

import io.swagger.annotations.ApiModelProperty;
import lombok.Data;

import javax.validation.constraints.NotBlank;

/**
 * 分片上传完成后的导入请求：分片已由 /upload-chunk 落盘到服务端临时目录，
 * 本请求触发合并 + 复用大图导入逻辑（LOAD DATA FROM INFILE）。
 */
@Data
public class GraphChunkImportRequest {

    @ApiModelProperty(value = "图谱名称", required = true)
    @NotBlank(message = "图谱名称不能为空")
    private String name;

    @ApiModelProperty(value = "描述信息")
    private String description;

    @ApiModelProperty(value = "本次上传会话ID（前端生成，用于定位临时分片目录）", required = true)
    @NotBlank(message = "uploadId不能为空")
    private String uploadId;

    @ApiModelProperty(value = "节点CSV文件名")
    private String nodesFileName;

    @ApiModelProperty(value = "边CSV文件名")
    private String edgesFileName;

    @ApiModelProperty(value = "节点分片总数", required = true)
    private Integer nodesTotal;

    @ApiModelProperty(value = "边分片总数", required = true)
    private Integer edgesTotal;

    @ApiModelProperty(value = "是否跳过端点完整性校验（大图建议 true）")
    private Boolean skipEndpointCheck = true;

    @ApiModelProperty(value = "导入前是否清理该图谱旧数据")
    private Boolean cleanBefore = false;
}
