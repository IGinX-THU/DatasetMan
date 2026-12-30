package com.tsinghua.service;

import org.springframework.cache.CacheManager;
import org.springframework.cache.annotation.EnableCaching;
import org.springframework.cache.jcache.JCacheCacheManager;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

import javax.cache.Caching;
import javax.cache.spi.CachingProvider;

/**
 * 图谱查询缓存配置：Spring Cache（@Cacheable）+ Ehcache 3 / JCache。
 *
 * <p>缓存策略优先读取 assembly 发行包内可编辑的 {@code config/ehcache.xml}，
 * 未找到时回退到 classpath:ehcache.xml（IDE 开发运行）：heap 32MB → offheap 64MB → disk 2GB，
 * TTL 5 分钟；大结果自动落盘，不占 JVM 堆，避免 OOM。服务退出/重启时自动清理磁盘缓存。</p>
 */
@Configuration
@EnableCaching
public class GraphCacheConfig {

    @Bean
    public CacheManager cacheManager() throws Exception {
        // 服务重启时自动清理上一次残留的非持久化磁盘缓存（含异常退出场景），
        // 保证每次启动都是干净缓存；优雅退出时 Ehcache 也会自动清理 non-persistent disk tier
        deleteDiskStoreDir();
        CachingProvider provider = Caching.getCachingProvider("org.ehcache.jsr107.EhcacheCachingProvider");
        java.net.URI configUri = resolveConfigUri();
        javax.cache.CacheManager jcacheManager = provider.getCacheManager(
                configUri,
                GraphCacheConfig.class.getClassLoader(),
                provider.getDefaultProperties());
        return new JCacheCacheManager(jcacheManager);
    }

    /**
     * 配置优先级：assembly 发行包根目录的 config/ehcache.xml（可像 application.yml 一样直接修改）
     * &gt; classpath:ehcache.xml（IDE 开发默认配置）。
     */
    private static java.net.URI resolveConfigUri() throws Exception {
        java.io.File external = new java.io.File("config/ehcache.xml");
        if (external.isFile()) {
            System.out.println("[GraphCache] 使用外部缓存配置: " + external.getAbsolutePath());
            return external.toURI();
        }
        java.net.URL cp = GraphCacheConfig.class.getClassLoader().getResource("ehcache.xml");
        if (cp != null) {
            return cp.toURI();
        }
        throw new IllegalStateException("未找到 ehcache.xml（config/ehcache.xml 或 classpath）");
    }

    /** 删除 ehcache.xml 中 persistence.directory 指向的临时磁盘目录 */
    private static void deleteDiskStoreDir() {
        java.io.File dir = new java.io.File(System.getProperty("java.io.tmpdir"), "datasetman-ehcache");
        if (!dir.exists()) {
            return;
        }
        deleteRecursively(dir);
    }

    private static void deleteRecursively(java.io.File file) {
        java.io.File[] children = file.listFiles();
        if (children != null) {
            for (java.io.File child : children) {
                deleteRecursively(child);
            }
        }
        if (!file.delete()) {
            // 文件被占用时忽略：下次启动 Ehcache 会重建非持久化磁盘存储
            System.err.println("[GraphCache] 无法清理磁盘缓存文件: " + file.getAbsolutePath());
        }
    }
}
