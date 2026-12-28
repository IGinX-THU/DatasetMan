package com.tsinghua.service;

import lombok.extern.slf4j.Slf4j;
import org.ehcache.Cache;
import org.ehcache.PersistentCacheManager;
import org.ehcache.config.builders.CacheConfigurationBuilder;
import org.ehcache.config.builders.CacheManagerBuilder;
import org.ehcache.config.builders.ResourcePoolsBuilder;
import org.ehcache.config.units.EntryUnit;
import org.ehcache.config.units.MemoryUnit;
import org.ehcache.expiry.Expirations;
import org.springframework.stereotype.Service;

import javax.annotation.PreDestroy;
import java.io.File;
import java.io.Serializable;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * 图谱查询结果缓存（对照 Neo4j 对比结论的 P0 优化）。
 *
 * <p>filesystem 引擎存在秒级乃至十秒级查询延迟抖动，报告 §6.5 指出只有缓存命中路径
 * 能确定性做到 &lt;100ms。缓存键包含「图谱名 + 数据版本 + 查询类型 + SQL/参数 + 上限」，
 * 导入/删除图谱时按图谱名主动失效。</p>
 *
 * <p>存储分层（Ehcache 3.8，防 OOM）：
 * <ul>
 *   <li>堆内热层仅 8 条，堆压力与结果大小无关；</li>
 *   <li>主体走磁盘层 256MB（默认 {@code ~/.datasetman/query-cache}，可用系统属性
 *       {@code datasetman.query-cache.dir} 覆盖），重启后缓存仍有效；</li>
 *   <li>单条结果估算超过 {@link #MAX_ENTRY_CHARS} 字符不入缓存；</li>
 *   <li>结果对象必须是标准 Serializable 结构（Map/List/String/Number），否则跳过缓存。</li>
 * </ul></p>
 *
 * <p>失效语义：TTL 5 分钟；图谱导入/删除时按图谱名前缀主动清空。若绕过本系统直接改写
 * IGinX 数据，重启前磁盘层可能保留旧结果（图谱 id 在键中，正常导入会生成新 id 不受影响）。</p>
 */
@Slf4j
@Service
public class GraphQueryCacheService {

    /** 缓存 TTL（分钟） */
    private static final long TTL_MINUTES = 5;
    /** 堆内热层条目数 */
    private static final int HEAP_ENTRIES = 8;
    /** 磁盘层容量（MB） */
    private static final int DISK_MB = 256;
    /** 单条结果粗估上限（字符数），约对应 4MB JSON 文本 */
    private static final int MAX_ENTRY_CHARS = 4 * 1024 * 1024;

    public static final String CACHE_NAME = "graphQueryCache";

    private final PersistentCacheManager cacheManager;
    private final Cache<String, Serializable> cache;
    private final boolean diskEnabled;

    @SuppressWarnings("unchecked")
    public GraphQueryCacheService() {
        PersistentCacheManager mgr = null;
        Cache<String, Serializable> c = null;
        boolean disk = false;
        try {
            mgr = (PersistentCacheManager) CacheManagerBuilder.newCacheManagerBuilder()
                    .with(CacheManagerBuilder.persistence(cacheDir()))
                    .withCache(CACHE_NAME, CacheConfigurationBuilder
                            .newCacheConfigurationBuilder(
                                    String.class, Serializable.class,
                                    ResourcePoolsBuilder.newResourcePoolsBuilder()
                                            .heap(HEAP_ENTRIES, EntryUnit.ENTRIES)
                                            .disk(DISK_MB, MemoryUnit.MB, true))
                            .withExpiry(Expirations.timeToLiveExpiration(
                                    org.ehcache.expiry.Duration.of(TTL_MINUTES, java.util.concurrent.TimeUnit.MINUTES))))
                    .build(true);
            c = mgr.getCache(CACHE_NAME, String.class, Serializable.class);
            disk = true;
            log.info("图谱查询缓存已启用磁盘层: dir={}, diskMB={}, heapEntries={}",
                    cacheDir(), DISK_MB, HEAP_ENTRIES);
        } catch (Exception e) {
            log.warn("磁盘缓存初始化失败，退化为纯堆内缓存（8 条）: {}", e.getMessage());
            try {
                mgr = (PersistentCacheManager) CacheManagerBuilder.newCacheManagerBuilder()
                        .withCache(CACHE_NAME, CacheConfigurationBuilder
                                .newCacheConfigurationBuilder(
                                        String.class, Serializable.class,
                                        ResourcePoolsBuilder.newResourcePoolsBuilder()
                                                .heap(HEAP_ENTRIES, EntryUnit.ENTRIES))
                                .withExpiry(Expirations.timeToLiveExpiration(
                                        org.ehcache.expiry.Duration.of(TTL_MINUTES, java.util.concurrent.TimeUnit.MINUTES))))
                        .build(true);
                c = mgr.getCache(CACHE_NAME, String.class, Serializable.class);
                disk = false;
            } catch (Exception e2) {
                log.error("缓存初始化彻底失败，查询将不做缓存: {}", e2.getMessage(), e2);
                mgr = null;
                c = null;
            }
        }
        this.cacheManager = mgr;
        this.cache = c;
        this.diskEnabled = disk;
    }

    private static File cacheDir() {
        String dir = System.getProperty("datasetman.query-cache.dir");
        if (dir == null || dir.isEmpty()) {
            dir = System.getProperty("user.home") + File.separator + ".datasetman" + File.separator + "query-cache";
        }
        return new File(dir);
    }

    public Object get(String key) {
        if (cache == null || key == null) {
            return null;
        }
        return cache.get(key);
    }

    public void put(String key, Object value) {
        if (cache == null || key == null || value == null) {
            return;
        }
        int chars = estimatedSize(value);
        if (chars <= 0 || chars > MAX_ENTRY_CHARS) {
            return;
        }
        if (!(value instanceof Serializable)) {
            // 磁盘层要求可序列化；含不可序列化字段的结果直接跳过，不影响正确性
            return;
        }
        try {
            cache.put(key, (Serializable) value);
        } catch (Exception e) {
            // 个别字段不可序列化等场景：放弃该条缓存，不影响查询主流程
            log.debug("缓存写入失败（忽略）: key={}, err={}", key, e.getMessage());
        }
    }

    /** 图谱数据变更（导入/删除）时清空该图谱的全部缓存 */
    public void invalidateGraph(String name) {
        if (cache == null || name == null) {
            return;
        }
        String prefix = name + "|";
        List<String> removed = new ArrayList<>();
        for (Cache.Entry<String, Serializable> e : cache) {
            if (e.getKey() != null && e.getKey().startsWith(prefix)) {
                removed.add(e.getKey());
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
        Map<String, Object> s = new LinkedHashMap<>();
        if (cache == null) {
            s.put("enabled", false);
            return s;
        }
        int entries = 0;
        for (Cache.Entry<String, Serializable> ignored : cache) {
            entries++;
        }
        s.put("enabled", true);
        s.put("diskEnabled", diskEnabled);
        s.put("entries", entries);
        s.put("heapEntries", HEAP_ENTRIES);
        s.put("diskMb", DISK_MB);
        s.put("maxEntryChars", MAX_ENTRY_CHARS);
        s.put("ttlMinutes", TTL_MINUTES);
        s.put("cacheDir", diskEnabled ? cacheDir().getAbsolutePath() : null);
        return s;
    }

    @PreDestroy
    public void shutdown() {
        if (cacheManager != null) {
            cacheManager.close();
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
