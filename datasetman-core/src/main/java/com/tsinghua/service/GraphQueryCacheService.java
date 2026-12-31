package com.tsinghua.service;

import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.cache.Cache;
import org.springframework.cache.CacheManager;
import org.springframework.stereotype.Service;

import java.util.LinkedHashMap;
import java.util.Map;

/**
 * 图谱查询结果缓存的门面（Spring Cache + Ehcache 3 / JCache）。
 *
 * <p>声明式缓存由 {@code @Cacheable(cacheNames = "graphQuery", ...)} 提供，
 * 本类负责三件注解不方便直接做的事：
 * <ul>
 *   <li>在主查询执行前主动探测缓存命中，命中时直接带 cacheHit=true 返回，连主 SQL 都不执行；</li>
 *   <li>导入/删除图谱时清空缓存（Ehcache 三级存储按键前缀遍历会触发磁盘值反序列化，
 *       图谱变更属于低频操作，直接 clear 既安全又不占堆）；</li>
 *   <li>暴露缓存存储策略给 /status 端点。</li>
 * </ul></p>
 *
 * <p>存储策略见 classpath:ehcache.xml：heap 32MB → offheap 64MB → disk 2GB（非持久化），
 * TTL 5 分钟；服务退出/重启时自动清理磁盘缓存，不留历史脏数据。</p>
 */
@Slf4j
@Service
public class GraphQueryCacheService {

    public static final String CACHE_NAME = "graphQuery";
    public static final long TTL_MS = 5L * 60 * 1000;
    /** G6 装配结果缓存（节点/边对象复用），heap-only tier 按引用存取 */
    public static final String G6_ASSEMBLY_CACHE_NAME = "g6Assembly";

    @Autowired
    private CacheManager cacheManager;

    /** 探测指定键是否已缓存（不触发加载），供自动分流入口在查主 SQL 之前短路返回 */
    public Cache.ValueWrapper getEntry(String key) {
        if (key == null) {
            return null;
        }
        Cache cache = cacheManager.getCache(CACHE_NAME);
        return cache == null ? null : cache.get(key);
    }

    public Object get(String key) {
        Cache.ValueWrapper entry = getEntry(key);
        return entry == null ? null : entry.get();
    }

    public void put(String key, Object value) {
        if (key == null || value == null) {
            return;
        }
        Cache cache = cacheManager.getCache(CACHE_NAME);
        if (cache != null) {
            cache.put(key, value);
        }
    }

    /** 图谱数据变更（导入/删除）时清空缓存，避免旧结果残留 */
    public void invalidateGraph(String name) {
        if (name == null) {
            return;
        }
        Cache cache = cacheManager.getCache(CACHE_NAME);
        if (cache != null) {
            cache.clear();
        }
        Cache assembly = cacheManager.getCache(G6_ASSEMBLY_CACHE_NAME);
        if (assembly != null) {
            assembly.clear();
        }
        log.info("图谱缓存已清空（含 G6 装配缓存）: name={}", name);
    }

    /** G6 装配缓存读取（heap tier 存对象引用，命中零拷贝零反序列化） */
    @SuppressWarnings("unchecked")
    public Map<String, Object> getG6(String key) {
        if (key == null) {
            return null;
        }
        Cache cache = cacheManager.getCache(G6_ASSEMBLY_CACHE_NAME);
        if (cache == null) {
            return null;
        }
        Cache.ValueWrapper w = cache.get(key);
        return w == null ? null : (Map<String, Object>) w.get();
    }

    /** G6 装配缓存写入 */
    public void putG6(String key, Map<String, Object> value) {
        if (key == null || value == null) {
            return;
        }
        Cache cache = cacheManager.getCache(G6_ASSEMBLY_CACHE_NAME);
        if (cache != null) {
            cache.put(key, value);
        }
    }

    public Map<String, Object> stats() {
        Map<String, Object> s = new LinkedHashMap<>();
        s.put("provider", "Spring Cache + Ehcache 3 (JCache)");
        s.put("tiers", "graphQuery: heap 32MB / offheap 64MB / disk 2GB (non-persistent); "
                + "g6Assembly: heap 100k entries (reference-held, no expiry tiers)");
        s.put("ttlMs", TTL_MS);
        return s;
    }
}
