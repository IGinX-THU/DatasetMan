package com.tsinghua.service;

import cn.edu.tsinghua.iginx.session.Session;
import cn.edu.tsinghua.iginx.session.SessionExecuteSqlResult;
import com.tsinghua.entity.KnowledgeGraphEntity;
import com.tsinghua.util.ConvertUtil;
import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Service;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.BitSet;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.stream.Collectors;

/**
 * 常用 Cypher 子集 → IGinX SQL 翻译（对照 Neo4j 对比结论的 P2 优化）。
 *
 * <p>支持：一跳/多跳定长 MATCH 链、WHERE 属性过滤（=、&lt;&gt;、IN、=~ 正则、
 * STARTS/ENDS WITH、布尔/数字/字符串字面量、alias:Label 标签过滤）、
 * RETURN 节点别名列表（图模式）或属性列（表格模式）、ORDER BY / SKIP / LIMIT。</p>
 *
 * <p>变长路径（{@code -[:TYPE*1..2]->}）无法用 IGinX CTE 表达（无 RECURSIVE），
 * 改走二级索引 Java BFS：按关系类型逐跳展开，返回图模式；起始节点过滤条件
 * 仍用 SQL 求解（属性列无索引，单表扫描可接受）。</p>
 */
@Slf4j
@Service
public class CypherQueryService {

    private static final int MAX_HOPS = 6;
    private static final int MAX_BFS_NODES = 20000;

    @Autowired
    private KnowledgeGraphService knowledgeGraphService;

    @Autowired
    private GraphQueryService graphQueryService;

    @Autowired
    private GraphSecondaryIndexService graphSecondaryIndexService;

    @Autowired
    private Session iginxSession;

    private static final Pattern NODE_PAT = Pattern.compile("\\((\\w+)(?::([\\w:]+))?\\)");
    private static final Pattern REL_PAT = Pattern.compile(
            "(<)?\\s*-\\[\\s*(\\w*)\\s*(?::\\s*([\\w|]+))?\\s*(\\*(\\d*)\\.\\.(\\d+)|\\*(\\d+)|\\*)?\\s*\\]-(>)?");

    public Map<String, Object> query(String name, String cypher, int limit) {
        long start = System.currentTimeMillis();
        KnowledgeGraphEntity graph = knowledgeGraphService.queryByName(name);
        if (graph == null) {
            throw new IllegalArgumentException("知识图谱不存在或无权访问: " + name);
        }
        CypherStatement st = parse(cypher);
        if (st.hasVarLength) {
            Map<String, Object> result = bfsQuery(graph, st);
            result.put("elapsedMs", System.currentTimeMillis() - start);
            result.put("cypher", cypher);
            return result;
        }
        String sql = toIginxSql(graph, st, limit);
        Map<String, Object> result = graphQueryService.queryMulti(name, sql, limit);
        result.put("cypher", cypher);
        result.put("translatedSql", sql);
        if (st.graphMode) {
            assembleGraph(graph, st, (List<Map<String, Object>>) result.get("rows"), result);
            // 图模式行数据已转成 nodes/edges，原始行不再回传以减小响应体
            result.remove("rows");
            result.remove("columns");
            result.remove("rowCount");
        } else {
            result.put("mode", "table");
        }
        result.put("elapsedMs", System.currentTimeMillis() - start);
        return result;
    }

    // ---------------------------------------------------------------- 解析

    static class CypherStatement {
        String startAlias;
        Map<String, Set<String>> nodeLabels = new LinkedHashMap<>();   // alias -> labels
        List<Hop> hops = new ArrayList<>();
        List<String> whereRaw = new ArrayList<>();
        List<ReturnItem> returns = new ArrayList<>();
        boolean graphMode = true;
        String orderBy;
        int skip = 0;
        Integer limitHint;
        boolean hasVarLength;
        String varLengthTypes;
        int varLengthMin = 1;
        int varLengthMax = 2;
        String varLengthStartProp;
        String varLengthStartValue;
    }

    static class Hop {
        String relVar;
        Set<String> relTypes;
        boolean leftArrow;
        boolean rightArrow;
        String fromAlias;
        String toAlias;
    }

    static class ReturnItem {
        String alias;
        String prop;        // null 表示整个别名
        boolean allProps;   // properties(alias)
        String outputName;
    }

    private CypherStatement parse(String cypher) {
        if (cypher == null || cypher.trim().isEmpty()) {
            throw new IllegalArgumentException("Cypher 查询不能为空");
        }
        String q = cypher.replaceAll("--[^\\n\\r]*", " ").replaceAll("/\\*[\\s\\S]*?\\*/", " ").trim();
        Matcher matchM = Pattern.compile("(?is)^\\s*MATCH\\b([\\s\\S]+)$").matcher(q);
        if (!matchM.find()) {
            throw new IllegalArgumentException("仅支持 MATCH 开头的 Cypher 查询");
        }
        CypherStatement st = new CypherStatement();
        String rest = matchM.group(1).trim();
        String patternBody;
        String where = "";
        Matcher whereM = Pattern.compile("(?is)\\bWHERE\\b([\\s\\S]*)$").matcher(rest);
        if (whereM.find()) {
            patternBody = rest.substring(0, whereM.start()).trim();
            // WHERE 段在 RETURN 之前结束，截掉 RETURN/ORDER BY/SKIP/LIMIT 尾部
            where = whereM.group(1)
                    .replaceAll("(?is)\\bRETURN\\b[\\s\\S]*$", "")
                    .trim();
        } else {
            patternBody = rest;
        }

        String returnPart = null;
        Matcher retM = Pattern.compile("(?is)\\bRETURN\\b([\\s\\S]*)$").matcher(patternBody);
        if (retM.find()) {
            patternBody = patternBody.substring(0, retM.start()).trim();
            String tail = retM.group(1).trim();
            Matcher orderM = Pattern.compile("(?is)\\bORDER\\s+BY\\b([\\s\\S]*?)(?:\\bSKIP\\b|\\bLIMIT\\b|$)").matcher(tail);
            if (orderM.find()) {
                st.orderBy = orderM.group(1).trim();
            }
            Matcher skipM = Pattern.compile("(?is)\\bSKIP\\s+(\\d+)").matcher(tail);
            if (skipM.find()) st.skip = Integer.parseInt(skipM.group(1));
            Matcher limitM = Pattern.compile("(?is)\\bLIMIT\\s+(\\d+)").matcher(tail);
            if (limitM.find()) st.limitHint = Integer.parseInt(limitM.group(1));
            returnPart = tail
                    .replaceAll("(?is)\\bORDER\\s+BY\\b[\\s\\S]*$", "")
                    .replaceAll("(?is)\\bSKIP\\s+\\d+", "")
                    .replaceAll("(?is)\\bLIMIT\\s+\\d+", "")
                    .trim();
        }
        parsePattern(st, patternBody);
        if (returnPart == null || returnPart.isEmpty()) {
            // 无 RETURN 时默认返回全部节点别名（图模式）
            for (String alias : st.nodeLabels.keySet()) {
                ReturnItem item = new ReturnItem();
                item.alias = alias;
                item.outputName = alias;
                st.returns.add(item);
            }
        } else {
            parseReturn(st, returnPart);
        }
        if (!where.isEmpty()) {
            parseWhere(st, where);
        }
        validateAliases(st);
        return st;
    }

    private void parsePattern(CypherStatement st, String pattern) {
        Matcher nodeM = NODE_PAT.matcher(pattern);
        if (!nodeM.find() || nodeM.start() != 0) {
            throw new IllegalArgumentException("MATCH 模式必须以节点模式开头，如 (a:Label)");
        }
        st.startAlias = nodeM.group(1);
        st.nodeLabels.put(st.startAlias, labelsOf(nodeM.group(2)));
        String current = st.startAlias;
        String rest = pattern.substring(nodeM.end()).trim();
        int guard = 0;
        while (!rest.isEmpty()) {
            if (++guard > MAX_HOPS + 1) {
                throw new IllegalArgumentException("MATCH 链路最长支持 " + MAX_HOPS + " 跳");
            }
            Matcher relM = REL_PAT.matcher(rest);
            if (!relM.find() || relM.start() != 0) {
                throw new IllegalArgumentException("无法解析的 MATCH 片段: " + rest);
            }
            String after = rest.substring(relM.end());
            Matcher nextNode = NODE_PAT.matcher(after);
            if (!nextNode.find() || nextNode.start() != 0) {
                throw new IllegalArgumentException("关系模式后必须紧跟节点模式: " + relM.group());
            }
            Hop hop = new Hop();
            hop.relVar = relM.group(2);
            hop.relTypes = relM.group(3) == null ? null : Arrays.stream(relM.group(3).split("\\|"))
                    .map(String::trim).filter(s -> !s.isEmpty()).collect(Collectors.toSet());
            hop.leftArrow = relM.group(1) != null;
            hop.rightArrow = relM.group(8) != null;
            hop.fromAlias = current;
            hop.toAlias = nextNode.group(1);
            if (!hop.leftArrow && !hop.rightArrow) {
                // 无方向默认按 -> 处理（IGinX JOIN 需要显式方向）
                hop.rightArrow = true;
            }
            if (relM.group(4) != null) {
                st.hasVarLength = true;
                st.varLengthTypes = relM.group(3);
                if (relM.group(5) != null && !relM.group(5).isEmpty()) {
                    st.varLengthMin = Math.max(1, Integer.parseInt(relM.group(5)));
                } else if (relM.group(7) != null && !relM.group(7).isEmpty()) {
                    st.varLengthMin = Math.max(1, Integer.parseInt(relM.group(7)));
                    st.varLengthMax = st.varLengthMin;
                }
                if (relM.group(6) != null && !relM.group(6).isEmpty()) {
                    st.varLengthMax = Integer.parseInt(relM.group(6));
                }
                if (st.varLengthMax > 6) st.varLengthMax = 6;
            }
            st.hops.add(hop);
            st.nodeLabels.putIfAbsent(hop.toAlias, labelsOf(nextNode.group(2)));
            current = hop.toAlias;
            rest = after.substring(nextNode.end()).trim();
        }
        // 零跳（单节点 MATCH）合法：翻译为单表 SELECT，无 JOIN
    }

    private static Set<String> labelsOf(String labelSpec) {
        if (labelSpec == null || labelSpec.isEmpty()) {
            return new LinkedHashSet<>();
        }
        return Arrays.stream(labelSpec.split(":"))
                .map(String::trim).filter(s -> !s.isEmpty())
                .collect(Collectors.toCollection(LinkedHashSet::new));
    }

    private void parseReturn(CypherStatement st, String returnPart) {
        boolean hasProp = false;
        for (String item : returnPart.split(",")) {
            String expr = item.trim();
            if (expr.isEmpty()) continue;
            ReturnItem ri = new ReturnItem();
            Matcher propsM = Pattern.compile("(?i)^properties\\s*\\(\\s*(\\w+)\\s*\\)(?:\\s+AS\\s+(\\w+))?$").matcher(expr);
            Matcher aliasM = Pattern.compile("^(\\w+)(?:\\s+AS\\s+(\\w+))?$").matcher(expr);
            Matcher propM = Pattern.compile("^(\\w+)\\.(\\w+)(?:\\s+AS\\s+(\\w+))?$").matcher(expr);
            if (propsM.matches()) {
                ri.alias = propsM.group(1);
                ri.allProps = true;
                ri.outputName = propsM.group(2) == null ? ri.alias : propsM.group(2);
                hasProp = true;
            } else if (propM.matches()) {
                ri.alias = propM.group(1);
                ri.prop = propM.group(2);
                ri.outputName = propM.group(3) == null ? ri.alias + "_" + ri.prop : propM.group(3);
                hasProp = true;
            } else if (aliasM.matches()) {
                ri.alias = aliasM.group(1);
                ri.outputName = aliasM.group(2) == null ? ri.alias : aliasM.group(2);
            } else {
                throw new IllegalArgumentException("暂不支持的 RETURN 表达式: " + expr
                        + "（支持 alias、alias.prop AS x、properties(alias)）");
            }
            st.returns.add(ri);
        }
        // 全部是纯节点别名 → 图模式；否则表格模式
        st.graphMode = !hasProp;
    }

    private void parseWhere(CypherStatement st, String where) {
        for (String cond : where.split("(?i)\\bAND\\b")) {
            String c = cond.trim();
            if (c.isEmpty()) continue;
            Matcher labelM = Pattern.compile("^(\\w+)\\s*:\\s*(\\w+)$").matcher(c);
            if (labelM.matches()) {
                st.nodeLabels.computeIfAbsent(labelM.group(1), k -> new LinkedHashSet<>()).add(labelM.group(2));
                continue;
            }
            if (!c.matches("(?i)^[\\w.]+\\s*(=|<>|!=|\\bIN\\b|\\bSTARTS\\s+WITH\\b|\\bENDS\\s+WITH\\b|=~)[\\s\\S]+$")) {
                throw new IllegalArgumentException("暂不支持的 WHERE 条件（仅支持 AND 连接的属性过滤）: " + c);
            }
            st.whereRaw.add(c);
        }
        // 变长路径：取起始别名上的第一个 = 过滤作为起点定位条件
        if (st.hasVarLength) {
            for (String c : st.whereRaw) {
                Matcher m = Pattern.compile("^" + Pattern.quote(st.startAlias)
                        + "\\.(\\w+)\\s*=\\s*(['\"]?)([\\w\\-]+)\\2$").matcher(c);
                if (m.matches()) {
                    st.varLengthStartProp = m.group(1);
                    st.varLengthStartValue = "'" + m.group(3).replace("'", "''") + "'";
                    st.whereRaw.remove(c);
                    break;
                }
            }
            if (st.varLengthStartProp == null) {
                throw new IllegalArgumentException("变长路径需要 WHERE 中给出起始节点过滤条件，如 WHERE "
                        + st.startAlias + ".plm_id_ = 'x'");
            }
        }
    }

    private void validateAliases(CypherStatement st) {
        for (ReturnItem item : st.returns) {
            if (!st.nodeLabels.containsKey(item.alias)) {
                throw new IllegalArgumentException("RETURN 引用了 MATCH 中不存在的别名: " + item.alias);
            }
        }
    }

    // ---------------------------------------------------------------- SQL 翻译

    private String toIginxSql(KnowledgeGraphEntity graph, CypherStatement st, int limit) {
        KnowledgeGraphService.NodeTableMeta nodeMeta =
                KnowledgeGraphService.NodeTableMeta.fromJson(graph.getNodeColumns());
        KnowledgeGraphService.EdgeTableMeta edgeMeta =
                KnowledgeGraphService.EdgeTableMeta.fromJson(graph.getEdgeColumns());
        String nodePath = graph.getNodePath();
        String edgePath = graph.getEdgePath();
        String idCol = quote(nodeMeta.idColumn);
        String srcCol = quote(edgeMeta.sourceColumn);
        String tgtCol = quote(edgeMeta.targetColumn);
        String typeCol = quote(edgeMeta.typeColumn == null ? edgeMeta.sourceColumn : edgeMeta.typeColumn);
        String labelCol = quote(nodeMeta.labelColumn == null ? nodeMeta.idColumn : nodeMeta.labelColumn);

        List<String> cols = new ArrayList<>();
        if (st.graphMode) {
            for (String alias : st.nodeLabels.keySet()) {
                for (String col : nodeMeta.columns) {
                    cols.add(colRef(st, alias) + quote(col) + " AS " + alias + "__" + col);
                }
            }
            int i = 1;
            for (Hop hop : st.hops) {
                String rv = relVarOf(hop, i++);
                cols.add("t_" + rv + "." + srcCol + " AS " + rv + "__source");
                cols.add("t_" + rv + "." + tgtCol + " AS " + rv + "__target");
                cols.add("t_" + rv + "." + typeCol + " AS " + rv + "__type");
            }
        } else {
            for (ReturnItem item : st.returns) {
                if (item.prop != null) {
                    if (nodeMeta.columns.stream().noneMatch(c -> c.equalsIgnoreCase(item.prop))) {
                        throw new IllegalArgumentException("节点表不存在属性列: " + item.alias + "." + item.prop);
                    }
                    cols.add(colRef(st, item.alias) + quote(item.prop) + " AS " + item.outputName);
                } else {
                    for (String col : nodeMeta.columns) {
                        cols.add(colRef(st, item.alias) + quote(col) + " AS " + item.alias + "__" + col);
                    }
                }
            }
        }
        if (cols.isEmpty()) {
            throw new IllegalArgumentException("RETURN 子句为空");
        }

        StringBuilder sql = new StringBuilder("SELECT ").append(String.join(", ", cols))
                .append(" FROM ").append(nodePath).append(" AS t_").append(st.startAlias);
        int i = 1;
        for (Hop hop : st.hops) {
            String rv = relVarOf(hop, i++);
            String joinSide = hop.leftArrow ? tgtCol : srcCol;
            String otherSide = hop.leftArrow ? srcCol : tgtCol;
            sql.append(" JOIN ").append(edgePath).append(" AS t_").append(rv)
                    .append(" ON t_").append(hop.fromAlias).append(".").append(idCol)
                    .append(" = t_").append(rv).append(".").append(joinSide);
            sql.append(" JOIN ").append(nodePath).append(" AS t_").append(hop.toAlias)
                    .append(" ON t_").append(rv).append(".").append(otherSide)
                    .append(" = t_").append(hop.toAlias).append(".").append(idCol);
        }

        List<String> conds = new ArrayList<>();
        for (Map.Entry<String, Set<String>> e : st.nodeLabels.entrySet()) {
            if (!e.getValue().isEmpty()) {
                conds.add(colRef(st, e.getKey()) + labelCol + " IN ("
                        + e.getValue().stream().map(CypherQueryService::sqlString).collect(Collectors.joining(", ")) + ")");
            }
        }
        i = 1;
        for (Hop hop : st.hops) {
            if (hop.relTypes != null && !hop.relTypes.isEmpty()) {
                String rv = relVarOf(hop, i++);
                conds.add("t_" + rv + "." + typeCol + " IN ("
                        + hop.relTypes.stream().map(CypherQueryService::sqlString).collect(Collectors.joining(", ")) + ")");
            }
        }
        for (String cond : st.whereRaw) {
            conds.add(translateCondition(cond, st, nodeMeta));
        }
        if (!conds.isEmpty()) {
            sql.append(" WHERE ").append(String.join(" AND ", conds));
        }
        if (st.orderBy != null && !st.orderBy.isEmpty()) {
            sql.append(" ORDER BY ").append(translateOrderBy(st.orderBy, st, nodeMeta));
        }
        // 仅当 Cypher 自带 LIMIT 时才下推；未写 LIMIT 不追加，结果集大小由数据本身决定
        if (st.limitHint != null) {
            sql.append(" LIMIT ").append(st.limitHint);
        }
        if (st.skip > 0) {
            sql.append(" OFFSET ").append(st.skip);
        }
        sql.append(";");
        return sql.toString();
    }

    /** 单表查询（零跳）时 IGinX 不识别别名前缀，必须去掉 t_alias.；JOIN 场景保留。 */
    private static String colRef(CypherStatement st, String alias) {
        return st.hops.isEmpty() ? "" : "t_" + alias + ".";
    }

    private static String relVarOf(Hop hop, int fallback) {
        return hop.relVar == null || hop.relVar.isEmpty() ? "r" + fallback : hop.relVar;
    }

    private String translateCondition(String cond, CypherStatement st,
                                      KnowledgeGraphService.NodeTableMeta nodeMeta) {
        Matcher m = Pattern.compile(
                "^(\\w+)\\.(\\w+)\\s*(=|<>|!=|\\bIN\\b|\\bSTARTS\\s+WITH\\b|\\bENDS\\s+WITH\\b|=~)\\s*([\\s\\S]+)$",
                Pattern.CASE_INSENSITIVE).matcher(cond);
        if (!m.matches()) {
            throw new IllegalArgumentException("暂不支持的 WHERE 条件: " + cond);
        }
        String alias = m.group(1);
        String prop = m.group(2);
        String op = m.group(3).trim();
        String value = m.group(4).trim();
        if (!st.nodeLabels.containsKey(alias)) {
            throw new IllegalArgumentException("WHERE 引用了 MATCH 中不存在的别名: " + alias);
        }
        if (nodeMeta.columns.stream().noneMatch(c -> c.equalsIgnoreCase(prop))) {
            throw new IllegalArgumentException("节点表不存在属性列: " + alias + "." + prop
                    + "（可用列: " + nodeMeta.columns + "）");
        }
        String col = colRef(st, alias) + quote(prop);
        if ("=".equals(op) || "<>".equals(op) || "!=".equals(op)) {
            return col + " " + ("!=".equals(op) ? "<>" : op) + " " + sqlValue(value);
        }
        if ("=~".equalsIgnoreCase(op)) {
            // Cypher =~ 为正则；IGinX LIKE 即正则语义，去掉内联大小写标志
            String regex = unquote(value).replaceAll("^\\(\\?i\\)", "");
            return col + " LIKE '" + regex.replace("'", "''") + "'";
        }
        if (op.toUpperCase(Locale.ROOT).contains("IN")) {
            List<String> items = Arrays.stream(value.replaceAll("^\\[|\\]$", "").split(","))
                    .map(String::trim).filter(s -> !s.isEmpty())
                    .map(CypherQueryService::sqlValue).collect(Collectors.toList());
            if (items.isEmpty()) {
                return "1 = 0";
            }
            return col + " IN (" + String.join(", ", items) + ")";
        }
        String literal = unquote(value).replace("'", "''");
        if (op.toUpperCase(Locale.ROOT).contains("STARTS")) {
            return col + " LIKE '^" + literal + "'";
        }
        return col + " LIKE '" + literal + "$'";
    }

    private String translateOrderBy(String orderBy, CypherStatement st,
                                    KnowledgeGraphService.NodeTableMeta nodeMeta) {
        String[] parts = orderBy.trim().split("\\s+");
        String expr = parts[0];
        String dir = parts.length > 1 && parts[1].equalsIgnoreCase("DESC") ? " DESC"
                : (parts.length > 1 && parts[1].equalsIgnoreCase("ASC") ? " ASC" : "");
        Matcher m = Pattern.compile("^(\\w+)\\.(\\w+)$").matcher(expr);
        if (m.matches()) {
            String alias = m.group(1);
            String prop = m.group(2);
            if (!st.nodeLabels.containsKey(alias)) {
                throw new IllegalArgumentException("ORDER BY 引用了 MATCH 中不存在的别名: " + alias);
            }
            if (nodeMeta.columns.stream().noneMatch(c -> c.equalsIgnoreCase(prop))) {
                throw new IllegalArgumentException("节点表不存在属性列: " + alias + "." + prop);
            }
            return colRef(st, alias) + quote(prop) + dir;
        }
        return expr + dir;
    }

    private static String sqlString(String s) {
        return "'" + s.replace("'", "''") + "'";
    }

    private static String sqlValue(String raw) {
        String v = raw.trim();
        if (v.equalsIgnoreCase("true") || v.equalsIgnoreCase("false")) {
            return "'" + v.toLowerCase(Locale.ROOT) + "'";
        }
        if (v.startsWith("'") || v.startsWith("\"")) {
            return "'" + unquote(v).replace("'", "''") + "'";
        }
        if (v.matches("-?\\d+(\\.\\d+)?")) {
            return v;
        }
        return "'" + v.replace("'", "''") + "'";
    }

    private static String unquote(String s) {
        String v = s.trim();
        if (v.length() >= 2 && ((v.startsWith("'") && v.endsWith("'")) || (v.startsWith("\"") && v.endsWith("\"")))) {
            return v.substring(1, v.length() - 1);
        }
        return v;
    }

    private static String quote(String column) {
        if (column == null) return "";
        return column.matches("[0-9A-Za-z_\\-]+") ? column : "`" + column.replace("`", "``") + "`";
    }

    // ---------------------------------------------------------------- 图模式组装

    @SuppressWarnings("unchecked")
    private void assembleGraph(KnowledgeGraphEntity graph, CypherStatement st,
                               List<Map<String, Object>> rows, Map<String, Object> result) {
        KnowledgeGraphService.NodeTableMeta nodeMeta =
                KnowledgeGraphService.NodeTableMeta.fromJson(graph.getNodeColumns());
        Map<String, Map<String, Object>> nodeById = new LinkedHashMap<>();
        Map<String, Map<String, Object>> edgeByKey = new LinkedHashMap<>();
        List<String> nodeAliases = new ArrayList<>(st.nodeLabels.keySet());
        int relIndex = 1;
        for (Map<String, Object> row : rows) {
            relIndex = 1;
            for (String alias : nodeAliases) {
                String id = prefixed(row, alias, nodeMeta.idColumn);
                if (id == null || nodeById.containsKey(id)) {
                    continue;
                }
                Map<String, Object> node = new LinkedHashMap<>();
                node.put("id", id);
                String labelRaw = prefixed(row, alias, nodeMeta.labelColumn);
                String label = labelRaw == null || labelRaw.isEmpty() ? id : labelRaw;
                node.put("label", label);
                node.put("labelType", labelRaw == null || labelRaw.isEmpty() ? "未分类" : labelRaw);
                Map<String, Object> props = new LinkedHashMap<>();
                for (String col : nodeMeta.columns) {
                    if (col.equals(nodeMeta.idColumn) || col.equals(nodeMeta.labelColumn)) continue;
                    String v = prefixed(row, alias, col);
                    if (v != null && !v.isEmpty()) props.put(col, v);
                }
                node.put("properties", props);
                nodeById.put(id, node);
            }
            for (Hop hop : st.hops) {
                String rv = relVarOf(hop, relIndex++);
                String s = prefixed(row, rv, "source");
                String t = prefixed(row, rv, "target");
                String type = prefixed(row, rv, "type");
                if (s == null || t == null) continue;
                String key = s + "\u0000" + t + "\u0000" + (type == null ? "" : type);
                if (edgeByKey.containsKey(key)) continue;
                Map<String, Object> edge = new LinkedHashMap<>();
                edge.put("source", s);
                edge.put("target", t);
                edge.put("label", type == null ? "" : type);
                edge.put("properties", new LinkedHashMap<String, Object>());
                edgeByKey.put(key, edge);
            }
        }
        List<Map<String, Object>> nodeList = new ArrayList<>(nodeById.values());
        List<Map<String, Object>> edgeList = new ArrayList<>(edgeByKey.values());
        // 接口层抽样与 SQL 图查询同一套上限与语义
        Map<String, Object> renderData = GraphQueryService.sampleForRender(nodeList, edgeList);
        result.put("nodes", renderData.get("nodes"));
        result.put("edges", renderData.get("edges"));
        result.put("totalNodes", nodeList.size());
        result.put("totalEdges", edgeList.size());
        result.put("sampled", renderData.get("sampled"));
        result.put("sampledNodes", renderData.get("sampledNodes"));
        result.put("sampledEdges", renderData.get("sampledEdges"));
        result.put("mode", "graph");
        result.put("resultType", "node");
    }

    private static String prefixed(Map<String, Object> row, String alias, String column) {
        if (column == null) return null;
        String clean = column.replace("\uFEFF", "").replace(":", "_");
        Object v = row.get(alias + "__" + clean);
        if (v == null) {
            for (Map.Entry<String, Object> e : row.entrySet()) {
                String key = e.getKey().replace("\uFEFF", "").toLowerCase(Locale.ROOT);
                if (key.startsWith((alias + "__").toLowerCase(Locale.ROOT))
                        && key.endsWith("." + clean.toLowerCase(Locale.ROOT))) {
                    v = e.getValue();
                    break;
                }
            }
        }
        if (v instanceof byte[]) {
            return new String((byte[]) v, java.nio.charset.StandardCharsets.UTF_8);
        }
        return v == null ? null : String.valueOf(v);
    }

    // ---------------------------------------------------------------- 变长路径 BFS

    private Map<String, Object> bfsQuery(KnowledgeGraphEntity graph, CypherStatement st) {
        KnowledgeGraphService.NodeTableMeta nodeMeta =
                KnowledgeGraphService.NodeTableMeta.fromJson(graph.getNodeColumns());
        GraphSecondaryIndexService.GraphIndex idx = graphSecondaryIndexService.ensureReady(graph, false);
        if (idx == null) {
            throw new IllegalStateException("变长路径依赖二级索引，索引尚未就绪，请稍后重试或调用 /index-rebuild");
        }
        // 起始节点：WHERE 中的属性过滤仍走 SQL（属性列无索引，单表扫描可接受）
        String startSql = "SELECT " + quote(nodeMeta.idColumn) + " FROM " + graph.getNodePath()
                + " WHERE " + quote(st.varLengthStartProp) + " = " + st.varLengthStartValue + " LIMIT 1;";
        List<Map<String, Object>> startRows;
        try {
            SessionExecuteSqlResult res = iginxSession.executeSql(startSql);
            startRows = ConvertUtil.getRecords(res);
        } catch (Exception e) {
            throw new RuntimeException("起始节点查询失败: " + e.getMessage(), e);
        }
        if (startRows.isEmpty()) {
            Map<String, Object> empty = new LinkedHashMap<>();
            empty.put("graph", graph.getName());
            empty.put("nodes", new ArrayList<>());
            empty.put("edges", new ArrayList<>());
            empty.put("totalNodes", 0);
            empty.put("totalEdges", 0);
            empty.put("mode", "graph");
            empty.put("resultType", "node");
            empty.put("cypherMode", "var-length-bfs");
            return empty;
        }
        String startId = String.valueOf(startRows.get(0).values().iterator().next());
        Integer startRow = idx.nodeRow(startId);
        if (startRow == null) {
            throw new IllegalArgumentException("起始节点不在二级索引中: " + startId);
        }
        Set<String> types = st.varLengthTypes == null ? null
                : Arrays.stream(st.varLengthTypes.split("\\|")).map(String::trim)
                        .filter(s -> !s.isEmpty()).collect(Collectors.toSet());

        Map<String, Map<String, Object>> nodes = new LinkedHashMap<>();
        Map<String, Map<String, Object>> edges = new LinkedHashMap<>();
        BitSet visitedEdges = new BitSet(idx.edgeCount());
        nodes.put(startId, idx.g6Node(startRow));
        List<String> frontier = new ArrayList<>();
        frontier.add(startId);
        Set<String> endNodes = new LinkedHashSet<>();
        for (int hop = 1; hop <= st.varLengthMax && !frontier.isEmpty(); hop++) {
            List<String> next = new ArrayList<>();
            for (String nodeId : frontier) {
                for (boolean sourceSide : new boolean[]{true, false}) {
                    for (int edgeRow : idx.edgeRowsByEndpoint(nodeId, sourceSide)) {
                        if (visitedEdges.get(edgeRow)) continue;
                        visitedEdges.set(edgeRow);
                        String s = idx.edgeSource(edgeRow);
                        String t = idx.edgeTarget(edgeRow);
                        String type = String.valueOf(idx.g6Edge(edgeRow).get("label"));
                        if (types != null && !types.isEmpty() && !types.contains(type)) {
                            continue;
                        }
                        String other = nodeId.equals(s) ? t : s;
                        Integer otherRow = idx.nodeRow(other);
                        if (otherRow == null) continue;
                        edges.put(s + "\u0000" + t + "\u0000" + type, idx.g6Edge(edgeRow));
                        if (hop >= st.varLengthMin) {
                            endNodes.add(other);
                        }
                        if (!nodes.containsKey(other)) {
                            nodes.put(other, idx.g6Node(otherRow));
                            if (nodes.size() >= MAX_BFS_NODES) {
                                frontier = new ArrayList<>();
                                hop = st.varLengthMax + 1;
                                break;
                            }
                            next.add(other);
                        }
                    }
                    if (nodes.size() >= MAX_BFS_NODES) break;
                }
                if (nodes.size() >= MAX_BFS_NODES) break;
            }
            frontier = next;
        }
        endNodes.add(startId);
        // 只保留路径末端节点及其关联边（对齐 apoc.path.expandConfig 的 last(nodes(path)) 语义）
        List<Map<String, Object>> keptNodes = nodes.values().stream()
                .filter(n -> endNodes.contains(String.valueOf(n.get("id")))).collect(Collectors.toList());
        List<Map<String, Object>> keptEdges = edges.values().stream()
                .filter(e -> endNodes.contains(String.valueOf(e.get("source")))
                        && endNodes.contains(String.valueOf(e.get("target")))).collect(Collectors.toList());
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("graph", graph.getName());
        result.put("mode", "graph");
        result.put("resultType", "node");
        result.put("cypherMode", "var-length-bfs");
        result.put("startNode", startId);
        result.put("minHops", st.varLengthMin);
        result.put("maxHops", st.varLengthMax);
        result.put("nodes", keptNodes);
        result.put("edges", keptEdges);
        result.put("totalNodes", keptNodes.size());
        result.put("totalEdges", keptEdges.size());
        return result;
    }
}
