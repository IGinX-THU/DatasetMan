package com.tsinghua.dto;

import lombok.Data;

/**
 * IGinX SQL 图查询请求（仿 Neo4j 的「写查询 → 出图」体验）。
 */
@Data
public class GraphQueryRequest {

    /** 图谱名称 */
    private String name;

    /** 单表 IGinX SELECT，例如 SELECT * FROM knowledge_graphs.demo.nodes WHERE label='部件' LIMIT 20000 */
    private String sql;

    /** 最多返回的节点/边数（<=0 表示使用服务端默认上限） */
    private Integer limit = 20000;
}
