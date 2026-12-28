package com.tsinghua.config;

import cn.edu.tsinghua.iginx.exception.SessionException;
import cn.edu.tsinghua.iginx.session.Session;
import cn.edu.tsinghua.iginx.session_v2.IginXClient;
import cn.edu.tsinghua.iginx.session_v2.IginXClientFactory;
import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

import java.util.List;

/**
 * IGinX配置类 - 统一Session管理版本
 * 通过SessionProxy自动管理Session的打开和关闭，业务代码无需手动管理
 */
@Slf4j
@Configuration
public class IginxConfig {

    @Value("${iginx.ip}")
    private String ip;

    @Value("${iginx.port}")
    private int port;

    @Value("${iginx.username}")
    private String username;

    @Value("${iginx.password}")
    private String password;

    @Value("${iginx.max-retry:3}")
    private int maxRetry;

    @Value("${iginx.pool-size:4}")
    private int poolSize;

    // Session 池化管理。
    // 背景：IginXClient/Session 的 thrift client 非线程安全，早期版本曾用"单连接 + 全局
    // sessionLock 串行"，所有查询排队在一条连接后面，一条慢查询会阻塞全部请求。
    // 现改为小连接池：每个池化 Session 独立 thrift 连接（服务端支持多 session 并行查询），
    // 业务线程借用/归还，互不串行；连接异常只销毁出问题的那条，不影响池内其他会话。
    @Bean
    public IginXClient iginxClient() {
        return IginXClientFactory.create(ip, port, username, password);
    }

    @Bean
    public Session iginxSession() {
        SessionProxy proxy = new SessionProxy(ip, port, username, password, poolSize);
        proxy.setMaxRetry(maxRetry);
        return proxy;
    }

    /**
     * Session 代理类 - 连接池化，自动管理借用/归还/重连
     */
    public static class SessionProxy extends Session {
        private final String host;
        private final int port;
        private final String username;
        private final String password;
        private final int poolSize;
        private final java.util.concurrent.BlockingQueue<Session> idle = new java.util.concurrent.LinkedBlockingQueue<>();
        private final java.util.concurrent.Semaphore capacity;
        private final java.util.concurrent.atomic.AtomicInteger liveCount = new java.util.concurrent.atomic.AtomicInteger();
        private int maxRetry;

        /** 池耗尽时等待归还的最长时间（秒） */
        private static final long BORROW_TIMEOUT_SECONDS = 30;

        public SessionProxy(String ip, int port, String username, String password, int poolSize) {
            super(ip, port, username, password);
            this.host = ip;
            this.port = port;
            this.username = username;
            this.password = password;
            this.poolSize = Math.max(1, poolSize);
            this.capacity = new java.util.concurrent.Semaphore(this.poolSize);
        }

        public void setMaxRetry(int maxRetry) {
            this.maxRetry = maxRetry;
        }

        @Override
        public void openSession() throws SessionException {
            // 池化模式下无需手动 open：连接在首次借用时按需创建并打开
        }

        @Override
        public void closeSession() throws SessionException {
            // 关闭并清空池内所有空闲连接；正被借用的连接在归还时自然关闭
            List<Session> drained = new java.util.ArrayList<>();
            idle.drainTo(drained);
            for (Session s : drained) {
                destroyQuietly(s);
            }
        }

        @Override
        public cn.edu.tsinghua.iginx.session.QueryDataSet executeQuery(String sql) throws SessionException {
            return executeWithRetry("executeQuery", s -> s.executeQuery(sql));
        }

        @Override
        public cn.edu.tsinghua.iginx.session.SessionExecuteSqlResult executeSql(String sql) throws SessionException {
            return executeWithRetry("executeSql", s -> s.executeSql(sql));
        }

        @Override
        public java.util.List<cn.edu.tsinghua.iginx.session.Column> showColumns() throws SessionException {
            return executeWithRetry("showColumns", s -> s.showColumns());
        }

        @Override
        public cn.edu.tsinghua.iginx.session.ClusterInfo getClusterInfo() throws SessionException {
            return executeWithRetry("getClusterInfo", s -> s.getClusterInfo());
        }

        @Override
        public void addStorageEngine(String ip, int port, cn.edu.tsinghua.iginx.thrift.StorageEngineType type, java.util.Map<String, String> extraParams) throws SessionException {
            executeWithRetry("addStorageEngine", s -> {
                s.addStorageEngine(ip, port, type, extraParams);
                return null;
            });
        }

        @Override
        public void removeStorageEngine(java.util.List<cn.edu.tsinghua.iginx.thrift.RemovedStorageEngineInfo> removedStorageEngineList, boolean isForAllIginx) throws SessionException {
            executeWithRetry("removeStorageEngine", s -> {
                s.removeStorageEngine(removedStorageEngineList, isForAllIginx);
                return null;
            });
        }

        @Override
        public cn.edu.tsinghua.iginx.utils.Pair<java.util.List<String>, Long> executeLoadCSV(String sql, String uploadedFileName) throws SessionException {
            return executeWithRetry("executeLoadCSV", s -> s.executeLoadCSV(sql, uploadedFileName));
        }

        @Override
        public void uploadFileChunk(cn.edu.tsinghua.iginx.thrift.FileChunk chunk) throws SessionException {
            executeWithRetry("uploadFileChunk", s -> {
                s.uploadFileChunk(chunk);
                return null;
            });
        }

        @Override
        public long commitTransformJob(java.util.List<cn.edu.tsinghua.iginx.thrift.TaskInfo> taskInfoList, cn.edu.tsinghua.iginx.thrift.ExportType exportType, String filePath) throws SessionException {
            return executeWithRetry("commitTransformJob", s -> s.commitTransformJob(taskInfoList, exportType, filePath));
        }

        @Override
        public long commitTransformJob(java.util.List<cn.edu.tsinghua.iginx.thrift.TaskInfo> taskInfoList, cn.edu.tsinghua.iginx.thrift.ExportType exportType, String fileName, String schedule) throws SessionException {
            return executeWithRetry("commitTransformJob", s -> s.commitTransformJob(taskInfoList, exportType, fileName, schedule));
        }

        @Override
        public long commitTransformJob(java.util.List<cn.edu.tsinghua.iginx.thrift.TaskInfo> taskInfoList, cn.edu.tsinghua.iginx.thrift.ExportType exportType, String fileName, String schedule, boolean stopOnFailure) throws SessionException {
            return executeWithRetry("commitTransformJob", s -> s.commitTransformJob(taskInfoList, exportType, fileName, schedule, stopOnFailure));
        }

        @Override
        public long commitTransformJob(String statement) throws SessionException {
            return executeWithRetry("commitTransformJob", s -> s.commitTransformJob(statement));
        }

        @Override
        public long commitTransformJobByYaml(String filepath) throws SessionException {
            return executeWithRetry("commitTransformJobByYaml", s -> s.commitTransformJobByYaml(filepath));
        }

        @Override
        public cn.edu.tsinghua.iginx.thrift.JobState queryTransformJobStatus(long jobId) throws SessionException {
            return executeWithRetry("queryTransformJobStatus", s -> s.queryTransformJobStatus(jobId));
        }

        @Override
        public java.util.Map<cn.edu.tsinghua.iginx.thrift.JobState, java.util.List<Long>> showEligibleJob(cn.edu.tsinghua.iginx.thrift.JobState jobState) throws SessionException {
            return executeWithRetry("showEligibleJob", s -> s.showEligibleJob(jobState));
        }

        @Override
        public void cancelTransformJob(long jobId) throws SessionException {
            executeWithRetry("cancelTransformJob", s -> {
                s.cancelTransformJob(jobId);
                return null;
            });
        }

        @Override
        public cn.edu.tsinghua.iginx.session.QueryDataSet executeQuery(String statement, int fetchSize) throws SessionException {
            return executeWithRetry("executeQuery", s -> s.executeQuery(statement, fetchSize));
        }

        @Override
        public void addStorageEngines(java.util.List<cn.edu.tsinghua.iginx.thrift.StorageEngine> storageEngines) throws SessionException {
            executeWithRetry("addStorageEngines", s -> {
                s.addStorageEngines(storageEngines);
                return null;
            });
        }

        @Override
        public cn.edu.tsinghua.iginx.session.CurveMatchResult curveMatch(java.util.List<String> paths, long startKey, long endKey, java.util.List<Double> curveQuery, long curveUnit) throws SessionException {
            return executeWithRetry("curveMatch", s -> s.curveMatch(paths, startKey, endKey, curveQuery, curveUnit));
        }

        @Override
        public cn.edu.tsinghua.iginx.thrift.LoadUDFResp executeRegisterTask(String statement) throws SessionException {
            return executeWithRetry("executeRegisterTask", s -> s.executeRegisterTask(statement));
        }

        @Override
        public cn.edu.tsinghua.iginx.thrift.LoadUDFResp executeRegisterTask(String statement, boolean isRemote) throws SessionException {
            return executeWithRetry("executeRegisterTask", s -> s.executeRegisterTask(statement, isRemote));
        }

        @Override
        public int getReplicaNum() throws SessionException {
            return executeWithRetry("getReplicaNum", s -> s.getReplicaNum());
        }

        @Override
        public cn.edu.tsinghua.iginx.session.SessionQueryDataSet queryLast(java.util.List<String> paths, long startKey, cn.edu.tsinghua.iginx.thrift.TimePrecision timePrecision) throws SessionException {
            return executeWithRetry("queryLast", s -> s.queryLast(paths, startKey, timePrecision));
        }

        @Override
        public cn.edu.tsinghua.iginx.session.SessionQueryDataSet queryLast(java.util.List<String> paths, long startKey) throws SessionException {
            return executeWithRetry("queryLast", s -> s.queryLast(paths, startKey));
        }

        @Override
        public cn.edu.tsinghua.iginx.session.SessionQueryDataSet queryLast(java.util.List<String> paths, long startKey, java.util.List<java.util.Map<String, java.util.List<String>>> tagsList) throws SessionException {
            return executeWithRetry("queryLast", s -> s.queryLast(paths, startKey, tagsList));
        }

        @Override
        public cn.edu.tsinghua.iginx.session.SessionQueryDataSet queryLast(java.util.List<String> paths, long startKey, java.util.List<java.util.Map<String, java.util.List<String>>> tagsList, cn.edu.tsinghua.iginx.thrift.TimePrecision timePrecision) throws SessionException {
            return executeWithRetry("queryLast", s -> s.queryLast(paths, startKey, tagsList, timePrecision));
        }

        @Override
        public cn.edu.tsinghua.iginx.session.SessionQueryDataSet queryData(java.util.List<String> paths, long startKey, long endKey) throws SessionException {
            return executeWithRetry("queryData", s -> s.queryData(paths, startKey, endKey));
        }

        @Override
        public cn.edu.tsinghua.iginx.session.SessionQueryDataSet queryData(java.util.List<String> paths, long startKey, long endKey, java.util.List<java.util.Map<String, java.util.List<String>>> tagsList) throws SessionException {
            return executeWithRetry("queryData", s -> s.queryData(paths, startKey, endKey, tagsList));
        }

        @Override
        public cn.edu.tsinghua.iginx.session.SessionQueryDataSet queryData(java.util.List<String> paths, long startKey, long endKey, java.util.List<java.util.Map<String, java.util.List<String>>> tagsList, cn.edu.tsinghua.iginx.thrift.TimePrecision timePrecision) throws SessionException {
            return executeWithRetry("queryData", s -> s.queryData(paths, startKey, endKey, tagsList, timePrecision));
        }

        @Override
        public cn.edu.tsinghua.iginx.session.SessionAggregateQueryDataSet aggregateQuery(java.util.List<String> paths, long startKey, long endKey, cn.edu.tsinghua.iginx.thrift.AggregateType aggregateType) throws SessionException {
            return executeWithRetry("aggregateQuery", s -> s.aggregateQuery(paths, startKey, endKey, aggregateType));
        }

        @Override
        public cn.edu.tsinghua.iginx.session.SessionAggregateQueryDataSet aggregateQuery(java.util.List<String> paths, long startKey, long endKey, cn.edu.tsinghua.iginx.thrift.AggregateType aggregateType, cn.edu.tsinghua.iginx.thrift.TimePrecision timePrecision) throws SessionException {
            return executeWithRetry("aggregateQuery", s -> s.aggregateQuery(paths, startKey, endKey, aggregateType, timePrecision));
        }

        @Override
        public cn.edu.tsinghua.iginx.session.SessionAggregateQueryDataSet aggregateQuery(java.util.List<String> paths, long startKey, long endKey, cn.edu.tsinghua.iginx.thrift.AggregateType aggregateType, java.util.List<java.util.Map<String, java.util.List<String>>> tagsList) throws SessionException {
            return executeWithRetry("aggregateQuery", s -> s.aggregateQuery(paths, startKey, endKey, aggregateType, tagsList));
        }

        @Override
        public cn.edu.tsinghua.iginx.session.SessionAggregateQueryDataSet aggregateQuery(java.util.List<String> paths, long startKey, long endKey, cn.edu.tsinghua.iginx.thrift.AggregateType aggregateType, java.util.List<java.util.Map<String, java.util.List<String>>> tagsList, cn.edu.tsinghua.iginx.thrift.TimePrecision timePrecision) throws SessionException {
            return executeWithRetry("aggregateQuery", s -> s.aggregateQuery(paths, startKey, endKey, aggregateType, tagsList, timePrecision));
        }

        @Override
        public cn.edu.tsinghua.iginx.session.SessionQueryDataSet downsampleQuery(java.util.List<String> paths, long startKey, long endKey, cn.edu.tsinghua.iginx.thrift.AggregateType aggregateType, long precision, cn.edu.tsinghua.iginx.thrift.TimePrecision timePrecision) throws SessionException {
            return executeWithRetry("downsampleQuery", s -> s.downsampleQuery(paths, startKey, endKey, aggregateType, precision, timePrecision));
        }

        @Override
        public cn.edu.tsinghua.iginx.session.SessionQueryDataSet downsampleQuery(java.util.List<String> paths, long startKey, long endKey, cn.edu.tsinghua.iginx.thrift.AggregateType aggregateType, long precision) throws SessionException {
            return executeWithRetry("downsampleQuery", s -> s.downsampleQuery(paths, startKey, endKey, aggregateType, precision));
        }

        @Override
        public cn.edu.tsinghua.iginx.session.SessionQueryDataSet downsampleQuery(java.util.List<String> paths, long startKey, long endKey, cn.edu.tsinghua.iginx.thrift.AggregateType aggregateType, long precision, java.util.List<java.util.Map<String, java.util.List<String>>> tagsList) throws SessionException {
            return executeWithRetry("downsampleQuery", s -> s.downsampleQuery(paths, startKey, endKey, aggregateType, precision, tagsList));
        }

        @Override
        public cn.edu.tsinghua.iginx.session.SessionQueryDataSet downsampleQuery(java.util.List<String> paths, long startKey, long endKey, cn.edu.tsinghua.iginx.thrift.AggregateType aggregateType, long precision, java.util.List<java.util.Map<String, java.util.List<String>>> tagsList, cn.edu.tsinghua.iginx.thrift.TimePrecision timePrecision) throws SessionException {
            return executeWithRetry("downsampleQuery", s -> s.downsampleQuery(paths, startKey, endKey, aggregateType, precision, tagsList, timePrecision));
        }

        @Override
        public void addUser(String username, String password, java.util.Set<cn.edu.tsinghua.iginx.thrift.AuthType> auths) throws SessionException {
            executeWithRetry("addUser", s -> {
                s.addUser(username, password, auths);
                return null;
            });
        }

        @Override
        public void updateUser(String username, String password, java.util.Set<cn.edu.tsinghua.iginx.thrift.AuthType> auths) throws SessionException {
            executeWithRetry("updateUser", s -> {
                s.updateUser(username, password, auths);
                return null;
            });
        }

        @Override
        public void deleteUser(String username) throws SessionException {
            executeWithRetry("deleteUser", s -> {
                s.deleteUser(username);
                return null;
            });
        }

        @Override
        public void deleteColumn(String path) throws SessionException {
            executeWithRetry("deleteColumn", s -> {
                s.deleteColumn(path);
                return null;
            });
        }

        @Override
        public void deleteColumns(java.util.List<String> paths) throws SessionException {
            executeWithRetry("deleteColumns", s -> {
                s.deleteColumns(paths);
                return null;
            });
        }

        @Override
        public void deleteColumns(java.util.List<String> paths, java.util.List<java.util.Map<String, java.util.List<String>>> tags, cn.edu.tsinghua.iginx.thrift.TagFilterType type) throws SessionException {
            executeWithRetry("deleteColumns", s -> {
                s.deleteColumns(paths, tags, type);
                return null;
            });
        }

        @Override
        public void deleteDataInColumn(String path, long startKey, long endKey) throws SessionException {
            executeWithRetry("deleteDataInColumn", s -> {
                s.deleteDataInColumn(path, startKey, endKey);
                return null;
            });
        }

        @Override
        public void deleteDataInColumns(java.util.List<String> paths, long startKey, long endKey) throws SessionException {
            executeWithRetry("deleteDataInColumns", s -> {
                s.deleteDataInColumns(paths, startKey, endKey);
                return null;
            });
        }

        @Override
        public void deleteDataInColumns(java.util.List<String> paths, long startKey, long endKey, java.util.List<java.util.Map<String, java.util.List<String>>> tagsList, cn.edu.tsinghua.iginx.thrift.TagFilterType type) throws SessionException {
            executeWithRetry("deleteDataInColumns", s -> {
                s.deleteDataInColumns(paths, startKey, endKey, tagsList, type);
                return null;
            });
        }

        @Override
        public void insertColumnRecords(java.util.List<String> paths, long[] keys, Object[] valuesList, java.util.List<cn.edu.tsinghua.iginx.thrift.DataType> dataTypeList) throws SessionException {
            executeWithRetry("insertColumnRecords", s -> {
                s.insertColumnRecords(paths, keys, valuesList, dataTypeList);
                return null;
            });
        }

        @Override
        public void insertColumnRecords(java.util.List<String> paths, long[] keys, Object[] valuesList, java.util.List<cn.edu.tsinghua.iginx.thrift.DataType> dataTypeList, java.util.List<java.util.Map<String, String>> tagsList) throws SessionException {
            executeWithRetry("insertColumnRecords", s -> {
                s.insertColumnRecords(paths, keys, valuesList, dataTypeList, tagsList);
                return null;
            });
        }

        @Override
        public void insertColumnRecords(java.util.List<String> paths, long[] keys, Object[] valuesList, java.util.List<cn.edu.tsinghua.iginx.thrift.DataType> dataTypeList, java.util.List<java.util.Map<String, String>> tagsList, cn.edu.tsinghua.iginx.thrift.TimePrecision precision) throws SessionException {
            executeWithRetry("insertColumnRecords", s -> {
                s.insertColumnRecords(paths, keys, valuesList, dataTypeList, tagsList, precision);
                return null;
            });
        }

        @Override
        public void insertNonAlignedColumnRecords(java.util.List<String> paths, long[] keys, Object[] valuesList, java.util.List<cn.edu.tsinghua.iginx.thrift.DataType> dataTypeList) throws SessionException {
            executeWithRetry("insertNonAlignedColumnRecords", s -> {
                s.insertNonAlignedColumnRecords(paths, keys, valuesList, dataTypeList);
                return null;
            });
        }

        @Override
        public void insertNonAlignedColumnRecords(java.util.List<String> paths, long[] keys, Object[] valuesList, java.util.List<cn.edu.tsinghua.iginx.thrift.DataType> dataTypeList, java.util.List<java.util.Map<String, String>> tagsList) throws SessionException {
            executeWithRetry("insertNonAlignedColumnRecords", s -> {
                s.insertNonAlignedColumnRecords(paths, keys, valuesList, dataTypeList, tagsList);
                return null;
            });
        }

        @Override
        public void insertNonAlignedColumnRecords(java.util.List<String> paths, long[] keys, Object[] valuesList, java.util.List<cn.edu.tsinghua.iginx.thrift.DataType> dataTypeList, java.util.List<java.util.Map<String, String>> tagsList, cn.edu.tsinghua.iginx.thrift.TimePrecision precision) throws SessionException {
            executeWithRetry("insertNonAlignedColumnRecords", s -> {
                s.insertNonAlignedColumnRecords(paths, keys, valuesList, dataTypeList, tagsList, precision);
                return null;
            });
        }

        @Override
        public void insertRowRecords(java.util.List<String> paths, long[] keys, Object[] valuesList, java.util.List<cn.edu.tsinghua.iginx.thrift.DataType> dataTypeList, java.util.List<java.util.Map<String, String>> tagsList) throws SessionException {
            executeWithRetry("insertRowRecords", s -> {
                s.insertRowRecords(paths, keys, valuesList, dataTypeList, tagsList);
                return null;
            });
        }

        @Override
        public void insertRowRecords(java.util.List<String> paths, long[] keys, Object[] valuesList, java.util.List<cn.edu.tsinghua.iginx.thrift.DataType> dataTypeList, java.util.List<java.util.Map<String, String>> tagsList, cn.edu.tsinghua.iginx.thrift.TimePrecision precision) throws SessionException {
            executeWithRetry("insertRowRecords", s -> {
                s.insertRowRecords(paths, keys, valuesList, dataTypeList, tagsList, precision);
                return null;
            });
        }

        @Override
        public void insertNonAlignedRowRecords(java.util.List<String> paths, long[] keys, Object[] valuesList, java.util.List<cn.edu.tsinghua.iginx.thrift.DataType> dataTypeList) throws SessionException {
            executeWithRetry("insertNonAlignedRowRecords", s -> {
                s.insertNonAlignedRowRecords(paths, keys, valuesList, dataTypeList);
                return null;
            });
        }

        @Override
        public void insertNonAlignedRowRecords(java.util.List<String> paths, long[] keys, Object[] valuesList, java.util.List<cn.edu.tsinghua.iginx.thrift.DataType> dataTypeList, java.util.List<java.util.Map<String, String>> tagsList) throws SessionException {
            executeWithRetry("insertNonAlignedRowRecords", s -> {
                s.insertNonAlignedRowRecords(paths, keys, valuesList, dataTypeList, tagsList);
                return null;
            });
        }

        @Override
        public void insertNonAlignedRowRecords(java.util.List<String> paths, long[] keys, Object[] valuesList, java.util.List<cn.edu.tsinghua.iginx.thrift.DataType> dataTypeList, java.util.List<java.util.Map<String, String>> tagsList, cn.edu.tsinghua.iginx.thrift.TimePrecision precision) throws SessionException {
            executeWithRetry("insertNonAlignedRowRecords", s -> {
                s.insertNonAlignedRowRecords(paths, keys, valuesList, dataTypeList, tagsList, precision);
                return null;
            });
        }

        /**
         * 从池中借用一条已打开的连接。
         * 顺序：先取空闲队列；取不到且池未满则新建；池满则直接带超时等待归还的连接。
         * 注意：池满时必须等待 idle 队列（归还路径只会 idle.offer），不能用信号量等待，
         * 否则归还永远不会唤醒排队线程（死等超时）。
         */
        private Session acquire() throws SessionException {
            Session s = idle.poll();
            if (s != null) {
                return s;
            }
            if (capacity.tryAcquire()) {
                try {
                    Session ns = new Session(host, port, username, password);
                    ns.openSession();
                    liveCount.incrementAndGet();
                    log.debug("创建池化 IGinX 会话 #{}", liveCount.get());
                    return ns;
                } catch (SessionException e) {
                    capacity.release();
                    throw e;
                }
            }
            // 池已满：等待其他线程归还
            try {
                s = idle.poll(BORROW_TIMEOUT_SECONDS, java.util.concurrent.TimeUnit.SECONDS);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                throw new SessionException("借用 IGinX 会话被中断", e);
            }
            if (s == null) {
                throw new SessionException("获取 IGinX 会话超时（池容量 " + poolSize + " 已全部占用且超过 "
                        + BORROW_TIMEOUT_SECONDS + "s 未归还）");
            }
            return s;
        }

        private void release(Session s) {
            if (s != null) {
                idle.offer(s);
            }
        }

        private void destroyQuietly(Session s) {
            try {
                s.closeSession();
            } catch (Exception e) {
                log.debug("关闭池化会话异常（忽略）: {}", e.getMessage());
            } finally {
                capacity.release();
            }
        }

        /**
         * 带重试机制的操作执行：每次执行从池中借一条连接，连接异常时销毁该连接并换新重试，
         * 其他连接不受影响
         */
        private <T> T executeWithRetry(String operation, SessionOperation<T> op) throws SessionException {
            int retryCount = 0;
            SessionException lastException = null;

            while (retryCount <= maxRetry) {
                Session s = null;
                try {
                    s = acquire();
                    return op.execute(s);
                } catch (SessionException e) {
                    lastException = e;

                    // 检查是否是连接相关的异常
                    if (isConnectionError(e)) {
                        retryCount++;
                        // 出问题的连接直接销毁，避免污染池内其他会话
                        if (s != null) {
                            destroyQuietly(s);
                            s = null;
                        }
                        if (retryCount > maxRetry) {
                            throw e;
                        }
                        log.warn("⚠️ 检测到连接异常: {} - 销毁连接并重试 (第 {}/{})",
                                e.getMessage(), retryCount, maxRetry);

                        // 短暂等待后重试
                        try {
                            Thread.sleep(100 * retryCount);
                        } catch (InterruptedException ie) {
                            Thread.currentThread().interrupt();
                            throw new SessionException("重试被中断", ie);
                        }
                    } else {
                        // 不是连接错误，连接本身健康，正常归还后抛出
                        throw e;
                    }
                } finally {
                    release(s);
                }
            }

            log.error("❌ 操作失败，已达最大重试次数: {}", maxRetry);
            throw lastException;
        }

        /**
         * 判断是否是连接相关的异常
         */
        private boolean isConnectionError(SessionException e) {
            if (e == null) {
                return false;
            }

            String message = e.getMessage();
            if (message == null) {
                return false;
            }

            // 检查常见的连接错误特征
            return message.contains("Connection reset") ||
                   message.contains("socket write error") ||
                   message.contains("SocketException") ||
                   message.contains("TTransportException") ||
                   message.contains("Connection refused") ||
                   message.contains("Broken pipe") ||
                   message.contains("Connection timed out");
        }

        @FunctionalInterface
        private interface SessionOperation<T> {
            T execute(Session s) throws SessionException;
        }

        // 委托其他方法
        @Override
        public String getHost() {
            return host;
        }

        @Override
        public int getPort() {
            return port;
        }

        @Override
        public String getUsername() {
            return username;
        }

        @Override
        public String getPassword() {
            return password;
        }
    }

}
