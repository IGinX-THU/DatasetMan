package com.tsinghua.dto;

import io.swagger.annotations.ApiModelProperty;
import lombok.Data;

import javax.validation.constraints.NotBlank;

/**
 * 大图导入请求：从「服务端本地文件路径」流式读取 CSV 并导入 IGinX。
 *
 * 面向百万顶点 / 千万边量级：走服务端本地路径 + 1MB 分块上传，
 * 避免 Base64 随 JSON 上传导致的内存与请求体膨胀。
 */
@Data
public class GraphImportPathRequest {

    @ApiModelProperty(value = "图谱名称", required = true)
    @NotBlank(message = "图谱名称不能为空")
    private String name;

    @ApiModelProperty(value = "描述信息")
    private String description;

    @ApiModelProperty(value = "节点CSV的服务端绝对路径", required = true)
    @NotBlank(message = "节点CSV路径不能为空")
    private String nodesFilePath;

    @ApiModelProperty(value = "关系CSV的服务端绝对路径", required = true)
    @NotBlank(message = "关系CSV路径不能为空")
    private String edgesFilePath;

    @ApiModelProperty(value = "是否跳过端点完整性校验（大图建议 true，默认 true）")
    private Boolean skipEndpointCheck = true;

    @ApiModelProperty(value = "导入前是否先清理该图谱旧数据（默认 false）")
    private Boolean cleanBefore = false;
}
