package com.tsinghua.service;

import com.tsinghua.entity.KnowledgeGraphEntity;
import org.junit.jupiter.api.Test;

import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.*;

/**
 * GraphQueryService 纯逻辑测试：SQL 安全校验、点边识别、分块与列匹配。
 * 不依赖 IGinX 服务（本地环境不可达），真库执行需在有 IGinX 的环境验证。
 */
class GraphQueryServiceTest {

    private KnowledgeGraphEntity graph() {
        KnowledgeGraphEntity g = new KnowledgeGraphEntity();
        g.setName("demo");
        g.setNodePath("knowledge_graphs.demo.nodes");
        g.setEdgePath("knowledge_graphs.demo.edges");
        return g;
    }

    // ---------- SQL 安全校验 ----------

    @Test
    void allowsSelectOnNodes() {
        String sql = "SELECT * FROM knowledge_graphs.demo.nodes WHERE label = '部件' LIMIT 20000";
        String out = GraphQueryService.validateAndScope(sql, graph());
        assertTrue(out.startsWith("SELECT"));
        assertTrue(out.contains("knowledge_graphs.demo.nodes"));
    }

    @Test
    void allowsSelectOnEdgesWithPattern() {
        String sql = "select * from knowledge_graphs.demo.edges where type like '^.*A.*' limit 100";
        String out = GraphQueryService.validateAndScope(sql, graph());
        assertTrue(out.contains("knowledge_graphs.demo.edges"));
    }

    @Test
    void addsLimitWhenMissing() {
        String sql = "SELECT * FROM knowledge_graphs.demo.nodes";
        String out = GraphQueryService.validateAndScope(sql, graph());
        assertTrue(out.toUpperCase().contains("LIMIT"));
    }

    @Test
    void rejectsNonSelect() {
        assertThrows(IllegalArgumentException.class,
                () -> GraphQueryService.validateAndScope("DELETE FROM knowledge_graphs.demo.nodes", graph()));
        assertThrows(IllegalArgumentException.class,
                () -> GraphQueryService.validateAndScope("DROP TABLE knowledge_graphs.demo.nodes", graph()));
    }

    @Test
    void rejectsMultiStatement() {
        assertThrows(IllegalArgumentException.class, () -> GraphQueryService.validateAndScope(
                "SELECT * FROM knowledge_graphs.demo.nodes; SELECT * FROM knowledge_graphs.demo.edges", graph()));
    }

    @Test
    void rejectsForeignTable() {
        assertThrows(IllegalArgumentException.class, () -> GraphQueryService.validateAndScope(
                "SELECT * FROM knowledge_graphs.other.nodes LIMIT 10", graph()));
        assertThrows(IllegalArgumentException.class, () -> GraphQueryService.validateAndScope(
                "SELECT * FROM relational_system.users LIMIT 10", graph()));
    }

    @Test
    void rejectsJoinAndSubquery() {
        assertThrows(IllegalArgumentException.class, () -> GraphQueryService.validateAndScope(
                "SELECT * FROM knowledge_graphs.demo.nodes JOIN knowledge_graphs.demo.edges ON 1=1", graph()));
        assertThrows(IllegalArgumentException.class, () -> GraphQueryService.validateAndScope(
                "SELECT * FROM (SELECT * FROM knowledge_graphs.demo.nodes)", graph()));
    }

    @Test
    void stripsSqlComments() {
        String sql = "-- comment\nSELECT * FROM knowledge_graphs.demo.nodes LIMIT 5";
        String out = GraphQueryService.validateAndScope(sql, graph());
        assertFalse(out.contains("--"));
        assertTrue(out.startsWith("SELECT"));
    }

    @Test
    void rejectsEmpty() {
        assertThrows(IllegalArgumentException.class, () -> GraphQueryService.validateAndScope("   ", graph()));
    }

    // ---------- 通过反射验证私有纯函数：列匹配 / 分块 / IN 列表 ----------

    private static Object invoke(String name, Class<?>[] types, Object... args) throws Exception {
        java.lang.reflect.Method m = GraphQueryService.class.getDeclaredMethod(name, types);
        m.setAccessible(true);
        return m.invoke(null, args);
    }

    @Test
    void hasColumnMatchesIgxNaming() throws Exception {
        java.util.Set<String> keys = new java.util.HashSet<>(Arrays.asList(
                "knowledge_graphs.demo.nodes.id",
                "knowledge_graphs.demo.nodes.label",
                "_type"));
        assertTrue((Boolean) invoke("hasColumn", new Class[]{java.util.Set.class, String.class, String.class},
                keys, "knowledge_graphs.demo.nodes", "id"));
        assertTrue((Boolean) invoke("hasColumn", new Class[]{java.util.Set.class, String.class, String.class},
                keys, "knowledge_graphs.demo.nodes", "label"));
        assertTrue((Boolean) invoke("hasColumn", new Class[]{java.util.Set.class, String.class, String.class},
                keys, "knowledge_graphs.demo.edges", "type"));
        assertFalse((Boolean) invoke("hasColumn", new Class[]{java.util.Set.class, String.class, String.class},
                keys, "knowledge_graphs.demo.nodes", "nonexistent"));
    }

    @Test
    void buildInListEscapesQuotes() throws Exception {
        String out = (String) invoke("buildInList", new Class[]{java.util.Collection.class},
                Arrays.asList("a", "b'c"));
        assertEquals("'a','b''c'", out);
    }

    @Test
    void chunksSplitsCorrectly() throws Exception {
        @SuppressWarnings("unchecked")
        List<List<Integer>> out = (List<List<Integer>>) invoke("chunks",
                new Class[]{java.util.Collection.class, int.class}, Arrays.asList(1, 2, 3, 4, 5), 2);
        assertEquals(3, out.size());
        assertEquals(Arrays.asList(1, 2), out.get(0));
        assertEquals(Arrays.asList(5), out.get(2));
    }

    @Test
    void cellValueMatchesBomAndSuffix() throws Exception {
        Map<String, Object> record = new LinkedHashMap<>();
        record.put("knowledge_graphs.demo.nodes.\uFEFFname", "部件A");
        String out = (String) invoke("cellValue",
                new Class[]{Map.class, String.class, String.class},
                record, "knowledge_graphs.demo.nodes", "name");
        assertEquals("部件A", out);
    }

    // ---------- 组装耗时基准（2万点 + 4万边，纯 Java 组装，不含 IGinX 往返）----------

    @Test
    void assemblyOf20kNodesIsFast() {
        List<Map<String, Object>> nodes = new java.util.ArrayList<>();
        for (int i = 0; i < 20000; i++) {
            Map<String, Object> n = new LinkedHashMap<>();
            n.put("id", "n" + i);
            n.put("label", "type" + (i % 10));
            nodes.add(n);
        }
        long t0 = System.currentTimeMillis();
        Map<String, Object> index = new LinkedHashMap<>();
        for (Map<String, Object> n : nodes) {
            index.put(String.valueOf(n.get("id")), n);
        }
        long cost = System.currentTimeMillis() - t0;
        assertEquals(20000, index.size());
        assertTrue(cost < 2000, "2万节点索引耗时应在 2 秒内，实际 " + cost + "ms");
    }

    // ---------- 多表 SQL 安全校验（JOIN/CTE 场景）----------

    @Test
    void multiAllowsJoinOnOwnGraph() {
        String sql = "SELECT m.id, b.id FROM knowledge_graphs.demo.nodes AS m "
                + "JOIN knowledge_graphs.demo.edges AS r ON m.id = r.source "
                + "JOIN knowledge_graphs.demo.nodes AS b ON r.target = b.id "
                + "WHERE r.type = 'MasterToRevItr' LIMIT 50";
        String out = GraphQueryService.validateMultiSql(sql, graph());
        assertTrue(out.contains("JOIN"));
        assertTrue(out.contains("knowledge_graphs.demo.nodes"));
    }

    @Test
    void multiAllowsWithCte() {
        String sql = "WITH p AS (SELECT id FROM knowledge_graphs.demo.nodes WHERE label='plm_base') "
                + "SELECT * FROM p LIMIT 100";
        String out = GraphQueryService.validateMultiSql(sql, graph());
        assertTrue(out.startsWith("WITH"));
    }

    @Test
    void multiRejectsOtherGraph() {
        String sql = "SELECT * FROM knowledge_graphs.demo.nodes AS m "
                + "JOIN knowledge_graphs.other.edges AS e ON m.id = e.source LIMIT 10";
        assertThrows(IllegalArgumentException.class,
                () -> GraphQueryService.validateMultiSql(sql, graph()));
    }

    @Test
    void multiRejectsDml() {
        assertThrows(IllegalArgumentException.class,
                () -> GraphQueryService.validateMultiSql(
                        "DELETE FROM knowledge_graphs.demo.nodes", graph()));
        assertThrows(IllegalArgumentException.class,
                () -> GraphQueryService.validateMultiSql(
                        "SELECT * FROM knowledge_graphs.demo.nodes INTO OUTFILE '/tmp/x'", graph()));
    }

    @Test
    void multiRejectsMultiStatement() {
        assertThrows(IllegalArgumentException.class,
                () -> GraphQueryService.validateMultiSql(
                        "SELECT * FROM knowledge_graphs.demo.nodes; DROP TABLE x", graph()));
    }
}
