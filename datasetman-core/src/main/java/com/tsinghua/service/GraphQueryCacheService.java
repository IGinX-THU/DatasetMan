package com.tsinghua.service;

import lombok.extern.slf4j.Slf4j;
import org.springframework.stereotype.Service;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

/**
 * 图谱查询结果缓存（对照 Neo4j 对比结论的 P0 优化）。
 *
 * <p>filesystem 引擎存在秒级乃至十秒级查询延迟抖动，报告 §6.5 指出只有缓存命中路径
 * 能确定性做到 &lt;100ms。缓存键包含「图谱名 + 数据版本 + 查询类型 + SQL/参数 + 上限」，
 * 导入/删除图谱时按图谱名主动失效；版本变化也会让旧键自然失效。</p>
 *
 * <p>存储形态：纯内存（ConcurrentHashMap），无磁盘层。命中结果带 cacheHit=true 标记，
 * 前端会显示「缓存命中」角标，控制台日志同步输出，可随时分辨结果来源。</p>
 *
 * <p>内存安全约束（防 OOM）：
 * <ul>
 *   <li>全局估算字符预算 {@link #MAX_TOTAL_CHARS}，超预算按「最近未使用优先」逐条淘汰；</li>
 *   <li>单条估算超过 {@link #MAX_ENTRY_CHARS} 直接不入缓存；</li>
 *   <li>估算覆盖图模式（nodes/edges）与表格模式（rows/columns）两种结果形态；</li>
 *   <li>写入段串行化，避免并发写入瞬间越过预算。</li>
 * </ul></p>
 */
@Slf4j
@Service
public class GraphQueryCacheService {

    /** 缓存 TTL（毫秒） */
    private static final long TTL_MS = 5L * 60 * 1000;
    /** 最大缓存条目数（超出后按 LRU 淘汰） */
    private static final int MAX_ENTRIES = 64;
    /** 单条结果粗估上限（字符数）：约对应 4MB JSON 文本 */
    private static final int MAX_ENTRY_CHARS = 4 * 1024 * 1024;
    /** 全局估算字符预算：所有条目之和不得超过，约对应 64MB JSON 文本、Java 堆占用约 128~192MB */
    private static final int MAX_TOTAL_CHARS = 64 * 1024 * 1024;

    private final ConcurrentHashMap<String, Entry> cache = new ConcurrentHashMap<>();

    public static class Entry {
        final Object value;
        final long expireAt;
        final int weightChars;
        volatile long lastAccess;

        Entry(Object value, long expireAt, int weightChars) {
            this.value = value;
            this.expireAt = expireAt;
            this.weightChars = weightChars;
            this.lastAccess = expireAt - TTL_MS;
        }
    }

    public Object get(String key) {
        Entry e = cache.get(key);
        if (e == null) {
            return null;
        }
        if (System.currentTimeMillis() > e.expireAt) {
            cache.remove(key, e);
            return null;
        }
        e.lastAccess = System.currentTimeMillis();
        return e.value;
    }

    public void put(String key, Object value) {
        if (key == null || value == null) {
            return;
        }
        int weight = estimatedSize(value);
        if (weight <= 0 || weight > MAX_ENTRY_CHARS) {
            return;
        }
        // 写入段串行化：预算扣减 + LRU 淘汰需要原子完成，查询缓存写入频率很低，无性能影响
        synchronized (this) {
            evictExpired();
            evictToBudget(weight);
            cache.put(key, new Entry(value, System.currentTimeMillis() + TTL_MS, weight));
        }
    }

    /** 图谱数据变更（导入/删除）时清空该图谱的全部缓存 */
    public void invalidateGraph(String name) {
        if (name == null) {
            return;
        }
        String prefix = name + "|";
        List<String> removed = new ArrayList<>();
        for (String key : cache.keySet()) {
            if (key.startsWith(prefix)) {
                removed.add(key);
            }
        }
        for (String key : removed) {
            cache.remove(key);
        }
        if (!removed.isEmpty()) {
            log.info("图谱缓存已失效: name={}, entries={}", name, removed.size());
        }
    }

    public Map<String, Object> stats() {
        long now = System.currentTimeMillis();
        int live = 0;
        long totalChars = 0;
        for (Entry e : cache.values()) {
            if (now <= e.expireAt) {
                live++;
                totalChars += e.weightChars;
            }
        }
        Map<String, Object> s = new LinkedHashMap<>();
        s.put("liveEntries", live);
        s.put("totalEstimatedChars", totalChars);
        s.put("maxTotalChars", MAX_TOTAL_CHARS);
        s.put("maxEntryChars", MAX_ENTRY_CHARS);
        s.put("maxEntries", MAX_ENTRIES);
        s.put("ttlMs", TTL_MS);
        return s;
    }

    /** 清掉已过期条目，回收预算 */
    private void evictExpired() {
        long now = System.currentTimeMillis();
        for (Map.Entry<String, Entry> e : cache.entrySet()) {
            if (now > e.getValue().expireAt) {
                cache.remove(e.getKey(), e.getValue());
            }
        }
    }

    /** 全局预算 / 条目数双约束：按最近未使用优先逐条淘汰 */
    private void evictToBudget(int incomingChars) {
        while (true) {
            long total = incomingChars;
            for (Entry e : cache.values()) {
                total += e.weightChars;
            }
            boolean overEntries = cache.size() >= MAX_ENTRIES;
            boolean overBudget = total > MAX_TOTAL_CHARS;
            if (!overEntries && !overBudget) {
                return;
            }
            String victim = null;
            long oldest = Long.MAX_VALUE;
            for (Map.Entry<String, Entry> e : cache.entrySet()) {
                if (e.getValue().lastAccess < oldest) {
                    oldest = e.getValue().lastAccess;
                    victim = e.getKey();
                }
            }
            if (victim == null) {
                return;
            }
            cache.remove(victim);
        }
    }

    /**
     * 粗估结果占用（字符数）。G6 节点/边含属性约 300~500 字符/条；
     * 表格行按列数与行数估算。无法识别的形态返回 0（不入缓存，宁可保守）。
     */
    private static int estimatedSize(Object value) {
        if (!(value instanceof Map)) {
            return 0;
        }
        Map<?, ?> m = (Map<?, ?>) value;
        int chars = 0;
        Object nodes = m.get("nodes");
        Object edges = m.get("edges");
        if (nodes instanceof List) {
            chars += ((List<?>) nodes).size() * 500;
        }
        if (edges instanceof List) {
            chars += ((List<?>) edges).size() * 400;
        }
        Object rows = m.get("rows");
        if (rows instanceof List) {
            Object cols = m.get("columns");
            int colCount = cols instanceof List ? Math.max(1, ((List<?>) cols).size()) : 8;
            chars += ((List<?>) rows).size() * colCount * 200;
        }
        return chars;
    }
}
