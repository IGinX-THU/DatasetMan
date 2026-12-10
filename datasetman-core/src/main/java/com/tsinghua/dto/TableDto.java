package com.tsinghua.dto;

import io.swagger.annotations.ApiModelProperty;
import lombok.AllArgsConstructor;
import lombok.Data;
import lombok.NoArgsConstructor;

import java.util.List;
import java.util.Map;

@Data
@NoArgsConstructor
@AllArgsConstructor
public class TableDto {
    @ApiModelProperty(value = "表头")
    private List<String> header;
    @ApiModelProperty(value = "数据对象列表")
    private List<Map<String, Object>> records;
    /**
     * 查询结果的原始文本输出，供前端在结果无法解析成表格时兜底展示。
     * 有 SessionExecuteSqlResult 时为 getResultInString 的 print 文本；
     * 无 session（Client 方式）时为结果的 toString。
     */
    @ApiModelProperty(value = "查询结果原始文本输出（兜底展示用）")
    private String printResult;

    /** 兼容原 2 参构造 */
    public TableDto(List<String> header, List<Map<String, Object>> records) {
        this(header, records, null);
    }
}
