package com.tsinghua.service;

import cn.edu.tsinghua.iginx.session.Session;
import cn.edu.tsinghua.iginx.session.SessionExecuteSqlResult;
import cn.edu.tsinghua.iginx.session_v2.DeleteClient;
import cn.edu.tsinghua.iginx.session_v2.IginXClient;
import cn.edu.tsinghua.iginx.session_v2.QueryClient;
import cn.edu.tsinghua.iginx.session_v2.query.*;
import cn.edu.tsinghua.iginx.thrift.*;
import cn.edu.tsinghua.iginx.utils.Pair;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.tsinghua.auth.service.DataPermissionService;
import com.tsinghua.auth.util.AuthUtil;
import com.tsinghua.dto.*;
import com.tsinghua.util.CommonUtil;
import com.tsinghua.util.ConvertUtil;
import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.http.HttpHeaders;
import org.springframework.stereotype.Service;
import org.springframework.web.multipart.MultipartFile;

import javax.servlet.http.HttpServletResponse;
import java.io.IOException;
import java.io.OutputStream;
import java.io.OutputStreamWriter;
import java.io.RandomAccessFile;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.*;


/**
 * 数据源管理服务
 */
@Slf4j
@Service
public class DataTableService {

    private static final int CHUNK_SIZE = 1024 * 1024; // 1MB，与源码一致

    private static final String KEY = "key";

    /** 文件视图可识别的文件扩展名（与前端 file-system-browser.js 保持一致） */
    private static final Set<String> FILE_EXTENSIONS = new HashSet<>(Arrays.asList(
            "jpg", "jpeg", "png", "gif", "bmp", "tif", "tiff", "webp", "svg", "ico",
            "mp4", "avi", "mov", "mkv", "webm", "flv", "wmv",
            "mp3", "wav", "ogg", "flac", "aac", "m4a",
            "txt", "csv", "json", "xml", "html", "htm", "md", "log", "css", "js", "java", "py", "sql",
            "pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx",
            "dxf", "stl", "msh", "pmdb", "prt", "step", "stp", "iges", "igs"
    ));

    private final ObjectMapper objectMapper = new ObjectMapper();

    @Autowired
    private Session iginxSession;

    /**
     * SQL 快捷查询（ribbon 输入框专用，不影响原数据查询接口）：
     * 执行只读 SQL（SELECT/SHOW），将游标式结果物化为 {columns, rows, truncated}，
     * 同时携带 IGinX 原始文本输出 printResult（等同 SessionExecuteSqlResult.print(true, "ms")），
     * 供前端在结果无法解析成表格时兜底展示。
     */
    public Object querySQL(String sql) {
        try {
            CommonUtil.validateSql(sql);
            // 本项目 IGinX 语法要求语句以分号结尾，ribbon 输入缺分号时自动补齐
            String normalized = sql.trim();
            if (!normalized.endsWith(";")) {
                sql = normalized + ";";
            }
            SessionExecuteSqlResult res = iginxSession.executeSql(sql);

            String printResult;
            try {
                printResult = res.getResultInString(true, "ms");
            } catch (Exception ex) {
                printResult = "";
            }
            String parseError = res.getParseErrorMsg();
            if (parseError != null && !parseError.isEmpty()) {
                Map<String, Object> fail = new LinkedHashMap<>();
                fail.put("parseable", false);
                fail.put("printResult", printResult == null || printResult.isEmpty()
                        ? parseError : printResult + "\n" + parseError);
                fail.put("parseErrorMsg", parseError);
                fail.put("sqlType", String.valueOf(res.getSqlType()));
                return fail;
            }
            List<String> paths = res.getPaths() != null ? res.getPaths() : new ArrayList<>();
            List<List<Object>> valueRows = res.getValues() != null ? res.getValues() : new ArrayList<>();
            long[] keys = res.getKeys();
            boolean hasKey = keys != null && keys.length > 0;
            List<String> columns = new ArrayList<>();
            if (hasKey) {
                columns.add("key");
            }
            columns.addAll(paths);
            final int maxRows = 1000;
            boolean truncated = valueRows.size() > maxRows;
            List<List<Object>> rows = new ArrayList<>();
            for (List<Object> row : valueRows) {
                if (rows.size() >= maxRows) {
                    break;
                }
                List<Object> out = new ArrayList<>(row.size() + 1);
                if (hasKey) {
                    out.add(keys[rows.size()]);
                }
                for (Object v : row) {
                    if (v instanceof byte[]) {
                        out.add(ConvertUtil.isValidUtf8((byte[]) v)
                                ? ConvertUtil.bytesToString((byte[]) v)
                                : ConvertUtil.bytesToBase64((byte[]) v));
                    } else {
                        out.add(v);
                    }
                }
                rows.add(out);
            }
            // 是否可解析成表格：无列（部分 SHOW / 空结果）时前端回退展示原始输出
            boolean parseable = !columns.isEmpty();
            Map<String, Object> data = new LinkedHashMap<>();
            data.put("parseable", parseable);
            data.put("printResult", printResult == null ? "" : printResult);
            data.put("sqlType", String.valueOf(res.getSqlType()));
            if (parseable) {
                data.put("columns", columns);
                data.put("rows", rows);
                data.put("truncated", truncated);
            }
            return data;
        } catch (Exception e) {
            String msg = e.getMessage();
            return e.getClass().getName() + (msg == null ? "" : (": " + msg));
        }
    }

    @Autowired
    private IginXClient iginxClient;

    @Autowired
    private DataPermissionService dataPermissionService;

    public TableDto queryData(DataQueryRequest request) {
        List<String> columns = new ArrayList<>();
        List<Map<String, Object>> resultSet = new ArrayList<>();
        IginXTable table = null;

        try {
            table = queryIginXTable(request);

            IginXHeader header = table.getHeader();
            if (header.hasTimestamp()) {
                log.info(KEY+"\t");
                columns.add(KEY);
            }
            for (IginXColumn column : header.getColumns()) {
                log.info(column.getName() + "\t");
                columns.add(column.getName());
            }

            List<IginXRecord> records = table.getRecords();
            for (IginXRecord record : records) {
                Map<String, Object> recordMap = new LinkedHashMap<>();
                if (header.hasTimestamp()) {
//                log.info(record.getKey() + "\t");
                    recordMap.put(KEY, record.getKey());
                }
//                recordMap.putAll(record.getValues());
                for (IginXColumn column: header.getColumns()) {
                    Object value = record.getValue(column.getName());
                    if (value instanceof byte[]) {
//                        // 根据列名判断是二进制数据还是文本数据
//                        if (ConvertUtil.isBinaryColumn(column.getName())) {
//                            // 二进制数据（如图片）使用Base64编码
//                            recordMap.put(column.getName(), ConvertUtil.bytesToBase64((byte[]) value));
//                        } else {
//                            // 文本数据使用UTF-8解码
//                            recordMap.put(column.getName(), ConvertUtil.bytesToString((byte[]) value));
//                        }
                        if (ConvertUtil.isValidUtf8((byte[]) value)) {
                            // 文本数据使用UTF-8解码
                            recordMap.put(column.getName(), ConvertUtil.bytesToString((byte[]) value));
                        } else {
                            // 二进制数据（如图片）使用Base64编码
                            recordMap.put(column.getName(), ConvertUtil.bytesToBase64((byte[]) value));
                        }
                    } else {
                        recordMap.put(column.getName(), value);
                    }
                }
                resultSet.add(recordMap);
            }
        } catch (Exception e) {
            log.warn("Client方式查询失败，尝试使用SQL方式查询: {}", e.getMessage());
            return queryDataBySql(request);
        }

        // Client方式查询成功但查无数据时，使用SQL方式再查一次兜底
        if (resultSet.isEmpty()) {
            log.info("Client方式查询无数据，尝试使用SQL方式再查一次, paths: {}", request.getPaths());
            return queryDataBySql(request);
        }

        // Client 方式无 session：按 IGinXTable 原始二维表结构逐行打印成文本（表头+数据行）
        return new TableDto(columns, resultSet, ConvertUtil.formatIginXTable(table));
    }

    /** 当Client方式查询失败时，使用SQL方式作为fallback */
    private TableDto queryDataBySql(DataQueryRequest request) {
        try {
            // 提取共同的表前缀
            String tablePrefix = extractCommonPrefix(request.getPaths());
            
            // 提取后缀路径
            List<String> suffixPaths = new ArrayList<>();
            for (String path : request.getPaths()) {
                if (path.startsWith(tablePrefix + ".")) {
                    String suffix = path.substring((tablePrefix + ".").length());
                    suffixPaths.add(suffix);
                } else {
                    suffixPaths.add(path);
                }
            }
            
            // 提取时间参数（默认值与Client方式queryIginXTable保持一致，endKey按timePrecision换算单位）
            long startKey = Optional.ofNullable(request.getStartTime()).orElse(0L);
            long endKey = Optional.ofNullable(request.getEndTime()).orElse(calculateMaxTime(request.getTimePrecision()));
            long precision = request.getPrecision();
            if (precision <= 0L) {
                precision = 1000L;
            }
            TimePrecision timePrecision;
            if (request.getTimePrecision() == null || TimePrecision.findByValue(request.getTimePrecision()) == null) {
                timePrecision = TimePrecision.MS;
            } else {
                timePrecision = TimePrecision.findByValue(request.getTimePrecision());
            }
            
            // 构建SQL
            String sql;
            if (request.getAggregateType() == null || AggregateType.findByValue(request.getAggregateType()) == null) {
                // SimpleQuery模式：SELECT suffixPath1, suffixPath2 FROM prefix WHERE key >= startKey AND key <= endKey
                String selectClause = String.join(", ", suffixPaths);
                String whereClause = String.format(" WHERE key >= %d AND key <= %d", startKey, endKey);
                sql = String.format("SELECT %s FROM %s%s;", selectClause, tablePrefix, whereClause);
            } else {
                // DownsampleQuery模式：SELECT aggregate(suffixPath) FROM prefix WHERE key >= startKey AND key <= endKey OVER WINDOW (SIZE precision IN [startKey, endKey])
                AggregateType aggregateType = AggregateType.findByValue(request.getAggregateType());
                String aggregateName = aggregateType.name();
                
                // 对每个后缀路径应用聚合函数
                List<String> aggregatePaths = suffixPaths.stream()
                    .map(suffix -> String.format("%s(%s)", aggregateName, suffix))
                    .collect(java.util.stream.Collectors.toList());
                String selectClause = String.join(", ", aggregatePaths);
                
                String whereClause = String.format(" WHERE key >= %d AND key <= %d", startKey, endKey);
                String windowClause = String.format(" OVER WINDOW (SIZE %d IN [%d, %d])", precision, startKey, endKey);
                sql = String.format("SELECT %s FROM %s%s%s;", selectClause, tablePrefix, whereClause, windowClause);
            }
            
            log.info("使用SQL方式查询: {}", sql);
            
            SessionExecuteSqlResult res = iginxSession.executeSql(sql);
            List<String> header = res.getPaths();
            List<Map<String, Object>> records = new ArrayList<>();
            List<List<Object>> rows = res.getValues();
            
            for(int j = 0; j < rows.size(); j++) {
                Map<String, Object> rs = new LinkedHashMap<>();
                long[] keys = res.getKeys();
                if (keys != null && keys.length > 0){
                    rs.put("key", keys[j]);
                }
                List<Object> row = rows.get(j);
                for (int i=0; i<=header.size() -1; i++){
                    Object value = row.get(i);
                    if (value instanceof byte[]) {
                        // 与Client方式的二进制转换逻辑保持一致：可读文本按UTF-8解码，否则Base64
                        if (ConvertUtil.isValidUtf8((byte[]) value)) {
                            rs.put(header.get(i), ConvertUtil.bytesToString((byte[]) value));
                        } else {
                            rs.put(header.get(i), ConvertUtil.bytesToBase64((byte[]) value));
                        }
                    } else {
                        rs.put(header.get(i), row.get(i));
                    }
                }
                records.add(rs);
            }
            
            List<String> columns = new ArrayList<>();
            if (res.getKeys() != null && res.getKeys().length > 0){
                columns.add("key");
            }
            columns.addAll(header);

            // SQL 方式有 session，原始文本输出取 IGinX print
            String printResult;
            try {
                printResult = res.getResultInString(true, "ms");
            } catch (Exception ex) {
                printResult = records.toString();
            }
            return new TableDto(columns, records, printResult == null ? records.toString() : printResult);
        } catch (Exception e) {
            log.error("SQL方式查询也失败", e);
            return new TableDto(new ArrayList<>(), new ArrayList<>(), "");
        }
    }

    /** 提取路径的共同前缀（表名） */
    private String extractCommonPrefix(List<String> paths) {
        if (paths == null || paths.isEmpty()) {
            return "";
        }
        String firstPath = paths.get(0);
        int lastDotIndex = firstPath.lastIndexOf('.');
        return lastDotIndex > 0 ? firstPath.substring(0, lastDotIndex) : firstPath;
    }

    public Long importData(MultipartFile file, DataImportRequest importConfig) throws Exception {
        Path tempFilePath = null;

        try {
            // iginxSession.openSession();
            String uploadedFileName = System.currentTimeMillis() + ".csv";
            // 1. 保存上传文件到临时位置
            tempFilePath = Files.createTempFile("iginx_upload_", ".csv");
            file.transferTo(tempFilePath.toFile());
            return importCsvFile(tempFilePath, importConfig.getTargetPath(), uploadedFileName, AuthUtil.getCurrentUsername());
        }  finally {
            // 清理临时文件
            if (tempFilePath != null) {
                Files.deleteIfExists(tempFilePath);
            }
            // iginxSession.closeSession();
        }
    }
    /**
     * 公用CSV导入方法
     * 分块上传CSV文件到IGinX并执行LOAD DATA
     *
     * @param csvFilePath CSV文件路径
     * @param targetPath 目标路径
     * @param uploadedFileName 上传后的文件名
     * @return 导入结果
     */
    public Long importCsvFile(Path csvFilePath, String targetPath, String uploadedFileName, String owner) throws Exception {
        return importCsvFile(csvFilePath, targetPath, uploadedFileName, owner, null);
    }

    /**
     * 公用CSV导入方法（支持指定 key 列）
     * @param keyColumn CSV 中作为 key 的列名，null 表示使用 CSV 第一列或自动生成
     */
    public Long importCsvFile(Path csvFilePath, String targetPath, String uploadedFileName, String owner, String keyColumn) throws Exception {

        // 1. 解析命令并获取服务端准备的状态/路径（如果需要）
        log.info("开始导入csv文件，csvFilePath：{}, targetPath:{}, uploadedFileName:{}, keyColumn:{}", csvFilePath, targetPath, uploadedFileName, keyColumn);

        // 2. 构建LOAD DATA SQL语句
        String sql;
        if (keyColumn != null && !keyColumn.trim().isEmpty()) {
            sql = String.format("LOAD DATA FROM INFILE '%s' AS CSV INTO %s set key '%s';",
                    uploadedFileName, targetPath, keyColumn.trim());
        } else {
            sql = String.format("LOAD DATA FROM INFILE '%s' AS CSV INTO %s;",
                    uploadedFileName, targetPath);
        }

        // 3. 分块读取临时文件并上传
        try (RandomAccessFile raf = new RandomAccessFile(csvFilePath.toFile(), "r")) {
            long offset = 0;
            byte[] buffer = new byte[CHUNK_SIZE];
            int bytesRead;
            while ((bytesRead = raf.read(buffer)) != -1) {
                byte[] dataToSend;
                if (bytesRead < CHUNK_SIZE) {
                    dataToSend = new byte[bytesRead];
                    System.arraycopy(buffer, 0, dataToSend, 0, bytesRead);
                } else {
                    dataToSend = buffer;
                }
                ByteBuffer data = ByteBuffer.wrap(dataToSend);
                FileChunk chunk = new FileChunk(uploadedFileName, offset, data, bytesRead);
                iginxSession.uploadFileChunk(chunk); // 关键步骤：上传文件块
                offset += bytesRead;
            }
        }

        // 4. 所有块上传完成后，执行导入SQL
        Pair<List<String>, Long> result = iginxSession.executeLoadCSV(sql, uploadedFileName);
        dataPermissionService.saveTablePrefix(targetPath, false, owner);
        return result.v;
    }

    public void exportData(DataQueryRequest request, HttpServletResponse response) {
        OutputStream outputStream = null;
        OutputStreamWriter writer = null;
        try {
            IginXTable table = queryIginXTable(request);;
            String fileName = "export_" + System.currentTimeMillis() + ".csv";
            // 设置响应头
            response.setContentType("text/csv");
            response.setCharacterEncoding("UTF-8");
            response.setHeader(HttpHeaders.CONTENT_DISPOSITION,
                "attachment; filename=\"" + fileName + "\"");
            
            outputStream = response.getOutputStream();
            writer = new OutputStreamWriter(outputStream, "UTF-8");

            // 直接一行一行写入表头和数据
            IginXHeader header = table.getHeader();
            if (header.hasTimestamp()) {
                writer.write("key,");
            }
            for (IginXColumn column: header.getColumns()) {
                writer.write(column.getName() + ",");
            }
            writer.write("\n");
            writer.flush();
            List<IginXRecord> records = table.getRecords();
            for (IginXRecord record: records) {
                if (header.hasTimestamp()) {
                    writer.write(record.getKey() + ",");
                }
                for (IginXColumn column: header.getColumns()) {
                    if (record.getValue(column.getName()) instanceof byte[]) {
                        writer.write(ConvertUtil.bytesToString((byte[]) record.getValue(column.getName())));
                    } else {
                        writer.write(String.valueOf(record.getValue(column.getName())));
                    }
                    writer.write(",");
                }
                writer.write("\n");
                writer.flush();
            }

        } catch (IOException e) {
            // 忽略客户端中断
            log.error("客户端中断", e);
        } catch (Exception e) {
            // 其他异常时，确保writer和outputStream已关闭
            if (writer != null) {
                try {
                    writer.close();
                } catch (Exception ex) {
                    log.error("关闭writer失败", ex);
                }
            }
            if (outputStream != null) {
                try {
                    outputStream.close();
                } catch (Exception ex) {
                    log.error("关闭outputStream失败", ex);
                }
            }
            log.error("导出数据失败", e);
            throw new RuntimeException("导出数据失败: " + e.getMessage(), e);
        }
    }

    /** 根据timePrecision计算最大时间（10000-01-01 23:59:59.999） */
    private long calculateMaxTime(Integer timePrecisionValue) {
        // 10000-01-01 23:59:59.999 毫秒级时间戳
        long maxTimeMs = 253402300799999L;
        
        if (timePrecisionValue == null) {
            return maxTimeMs; // 默认毫秒
        }
        
        TimePrecision timePrecision = TimePrecision.findByValue(timePrecisionValue);
        if (timePrecision == null) {
            return maxTimeMs; // 默认毫秒
        }
        
        // 根据不同的时间精度转换为对应的单位
        switch (timePrecision) {
            case NS: // 纳秒：毫秒 * 1,000,000
                return maxTimeMs * 1000000;
            case US: // 微秒：毫秒 * 1,000
                return maxTimeMs * 1000;
            case MS: // 毫秒：不转换
                return maxTimeMs;
            case S: // 秒：毫秒 / 1,000
                return maxTimeMs / 1000;
            case MIN: // 分：毫秒 / 60,000
                return maxTimeMs / 60000;
            case HOUR: // 时：毫秒 / 3,600,000
                return maxTimeMs / 3600000;
            case DAY: // 天：毫秒 / 86,400,000
                return maxTimeMs / 86400000;
            case WEEK: // 周：毫秒 / 604,800,000
                return maxTimeMs / 604800000;
            case MONTH: // 月：毫秒 / 25,920,000,000（近似）
                return maxTimeMs / 2592000000L;
            case YEAR: // 年：毫秒 / 315,360,000,000（近似）
                return maxTimeMs / 31536000000L;
            default:
                return maxTimeMs;
        }
    }

    public IginXTable queryIginXTable(DataQueryRequest request) {
        QueryClient queryClient = iginxClient.getQueryClient();

        Set<String> paths = new HashSet<>(request.getPaths());
        // 最小时间（1970-01-01）
        long startKey = Optional.ofNullable(request.getStartTime()).orElse(0L);
        // 根据timePrecision计算最大时间
        long endKey = Optional.ofNullable(request.getEndTime()).orElse(calculateMaxTime(request.getTimePrecision()));
        long precision = request.getPrecision();
        if (precision <= 0L) {
            precision = 1000L;
        }
        TimePrecision timePrecision;
        if (request.getTimePrecision() == null || TimePrecision.findByValue(request.getTimePrecision()) == null) {
            timePrecision = TimePrecision.MS;
        } else {
            timePrecision = TimePrecision.findByValue(request.getTimePrecision());
        }

        IginXTable table;
        if (request.getAggregateType() == null || AggregateType.findByValue(request.getAggregateType()) == null) {
            table = queryClient.query(
                    SimpleQuery.builder()
                            .addMeasurements(paths)
                            .startKey(startKey)
                            .endKey(endKey)
                            .build()
            );
        } else {
            table = queryClient.query(DownsampleQuery.builder()
                    .addMeasurements(paths)
                    .startKey(startKey)
                    .endKey(endKey)
                    .aggregate(AggregateType.findByValue(request.getAggregateType()))
                    .precision(precision)
                    .timePrecision(timePrecision.name())
                    .build());
        }
        return table;
    }

    public void deleteData(DataQueryRequest request) {
        DeleteClient deleteClient = iginxClient.getDeleteClient();
        // 删除多个时间序列在 [startTime, endTime) 这段时间上的数据
        deleteClient.deleteMeasurementsData(request.getPaths(), request.getStartTime(), request.getEndTime());
    }

    public TimeRangeResponse getTimeRange(TimeRangeRequest request) throws Exception {
        TimeRangeResponse response = new TimeRangeResponse();
        String tableName = request.getTableName();
        List<String> fieldList = request.getInputsBind() == null ? Collections.emptyList() : request.getInputsBind().stream()
                .map(InputBindDto::getSourceField)
                .filter(Objects::nonNull)
                .collect(java.util.stream.Collectors.toList());
        String field = fieldList.isEmpty() ? "*" : String.join(",", fieldList);
        log.info("查询数据表时间范围,数据表: {},字段: {},", tableName, field);

        String minSql = "SELECT %s FROM %s where 1=1 limit 1;";
        SessionExecuteSqlResult minResult = iginxSession.executeSql(String.format(minSql, field, tableName));
        Long minKey = minResult.getKeys()[0];

        String maxSql = "SELECT %s FROM %s where 1=1 order by key desc limit 1;";
        SessionExecuteSqlResult maxResult = iginxSession.executeSql(String.format(maxSql, field, tableName));
        Long maxKey = maxResult.getKeys()[0];

        response.setMinKey(minKey);
        response.setMaxKey(maxKey);
        log.info("时间范围查询结果: minKey={}, maxKey={}", minKey, maxKey);
        return response;
    }

    /**
     * 流式查询数据，专门用于大文件查询
     * 使用Consumer查询IginX放入队列，从队列流式写入HTTP响应（二进制数据）
     */
    public void queryDataStreaming(DataQueryRequest request, HttpServletResponse response) {
        try {
            log.info("开始流式查询，路径: {}", request.getPaths());
            response.setStatus(HttpServletResponse.SC_OK);
            response.setContentType("application/octet-stream");
            response.setHeader(HttpHeaders.CACHE_CONTROL, "no-cache, no-store, must-revalidate");
            response.setHeader(HttpHeaders.PRAGMA, "no-cache");
            response.setHeader(HttpHeaders.EXPIRES, "0");
            // 先按路径末段扩展名判断是否为真文件：文件路径形如 file_system.fs.video.zkfdv4.mp4，
            // 末段是扩展名；而测点/普通列路径末段是列名（如 ENGINE_NO、FAULT_DATE），
            // 它们的值在 IGinX 里也是 byte[]，不能再被误当文件字节返回。
            boolean looksLikeFile = looksLikeFileData(request.getPaths());
            boolean hasFileData = looksLikeFile && streamFileBytes(request.getPaths(), response.getOutputStream());
            if (!hasFileData) {
                // 路径不是文件，或 Client 方式没取到任何 byte[] chunk：回退用 session 执行等价 SQL，
                // 把 IGinX 原始 print 文本转成二进制流返回（响应标记 text/plain，前端按文本预览）。
                log.info("非文件数据（looksLikeFile={}），回退 session 查询 print, paths: {}", looksLikeFile, request.getPaths());
                String printResult;
                try {
                    printResult = queryPrintBySession(request);
                } catch (Exception ex) {
                    log.error("session print 回退查询失败", ex);
                    printResult = "查询失败: " + ex.getMessage();
                }
                if (printResult == null) {
                    printResult = "";
                }
                byte[] printBytes = printResult.getBytes(StandardCharsets.UTF_8);
                response.setHeader("X-Query-Fallback", "print");
                response.setContentType("text/plain;charset=UTF-8");
                response.getOutputStream().write(printBytes);
                response.getOutputStream().flush();
                log.info("print 回退输出完成，字节数: {}", printBytes.length);
            }
        } catch (IOException e) {
            log.error("流式查询失败", e);
            throw new RuntimeException("流式查询失败: " + e.getMessage(), e);
        }
    }

    /**
     * 判断是否为文件数据路径：最后一个路径段是已知文件扩展名。
     * 真文件路径形如 file_system.fs.video.zkfdv4.mp4（末段 mp4）或带 \ 分隔的 mp4，
     * 而普通测点路径末段是列名（ENGINE_NO、FAULT_DATE 等），不在扩展名集合内。
     * 多个路径时，只要有一个是文件扩展名即视为文件查询。
     */
    private boolean looksLikeFileData(Collection<String> paths) {
        if (paths == null || paths.isEmpty()) {
            return false;
        }
        for (String path : paths) {
            if (path == null || path.isEmpty()) {
                continue;
            }
            // 统一分隔符，取最后一段
            String normalized = path.replace('\\', '/').replace('.', '/');
            String[] segments = normalized.split("/");
            if (segments.length == 0) {
                continue;
            }
            String last = segments[segments.length - 1].trim().toLowerCase(Locale.ROOT);
            if (FILE_EXTENSIONS.contains(last)) {
                return true;
            }
        }
        return false;
    }

    /** 非文件数据回退：用 session 执行等价 SQL，返回 IGinX 原始 print 文本 */
    private String queryPrintBySession(DataQueryRequest request) {
        String tablePrefix = extractCommonPrefix(request.getPaths());
        List<String> suffixPaths = new ArrayList<>();
        for (String path : request.getPaths()) {
            if (path.startsWith(tablePrefix + ".")) {
                suffixPaths.add(path.substring((tablePrefix + ".").length()));
            } else {
                suffixPaths.add(path);
            }
        }
        String selectClause = suffixPaths.isEmpty() ? "*" : String.join(", ", suffixPaths);
        String sql = "SELECT " + selectClause + " FROM " + tablePrefix + ";";
        log.info("非文件数据回退 SQL: {}", sql);
        try {
            SessionExecuteSqlResult res = iginxSession.executeSql(sql);
            String print;
            try {
                print = res.getResultInString(true, "ms");
            } catch (Exception ex) {
                log.warn("getResultInString 失败: {}", ex.getMessage());
                print = null;
            }
            if (print == null || print.isEmpty()) {
                String err = res.getParseErrorMsg();
                print = (err != null && !err.isEmpty()) ? err : "";
            }
            return print;
        } catch (Exception e) {
            log.error("session 回退查询执行失败, sql: {}", sql, e);
            return "查询失败: " + e.getMessage();
        }
    }

    /**
     * 读取文件型数据原始字节（与 POST /api/data/fs/query 相同：按 key 顺序拼接各 chunk）。
     */
    public byte[] queryFileBytes(Collection<String> paths) {
        java.io.ByteArrayOutputStream bos = new java.io.ByteArrayOutputStream();
        streamFileBytes(paths, bos);
        return bos.toByteArray();
    }

    /**
     * 文件数据视图同款查询：SimpleQuery 流式取出 byte[] chunk，按顺序写入输出流。
     */
    public boolean streamFileBytes(Collection<String> paths, OutputStream outputStream) {
        QueryClient queryClient = iginxClient.getQueryClient();
        Set<String> measurementPaths = new HashSet<>(paths);
        long startKey = 0L;
        long endKey = Long.MAX_VALUE;

        final java.util.concurrent.BlockingQueue<byte[]> queue = new java.util.concurrent.LinkedBlockingQueue<>();
        final int[] recordCount = {0};
        final long[] totalBytes = {0};
        final java.util.concurrent.CountDownLatch latch = new java.util.concurrent.CountDownLatch(1);

        Thread consumerThread = new Thread(() -> {
            try {
                queryClient.query(
                    SimpleQuery.builder()
                        .addMeasurements(measurementPaths)
                        .startKey(startKey)
                        .endKey(endKey)
                        .build(),
                    record -> {
                        for (IginXColumn column: record.getHeader().getColumns()) {
                            Object value = record.getValue(column.getName());
                            if (value instanceof byte[]) {
                                byte[] bytes = (byte[]) value;
                                try {
                                    queue.put(bytes);
                                    recordCount[0]++;
                                    totalBytes[0] += bytes.length;
                                } catch (InterruptedException e) {
                                    log.error("放入队列失败", e);
                                }
                            }
                        }
                    }
                );
            } catch (Exception e) {
                log.error("Consumer线程异常", e);
            } finally {
                latch.countDown();
            }
        });

        consumerThread.start();

        final long[] writtenBytes = {0};
        try {
            byte[] data;
            while (true) {
                data = queue.poll(1, java.util.concurrent.TimeUnit.SECONDS);
                if (data == null) {
                    if (latch.await(100, java.util.concurrent.TimeUnit.MILLISECONDS)) {
                        break;
                    }
                    continue;
                }
                outputStream.write(data);
                outputStream.flush();
                writtenBytes[0] += data.length;
            }
            log.info("Consumer完成，放入队列记录数: {}, 总字节数: {}", recordCount[0], totalBytes[0]);
            log.info("流式查询完成，写入记录数: {}, 写入字节数: {}", recordCount[0], writtenBytes[0]);
        } catch (InterruptedException e) {
            log.error("从队列取数据被中断", e);
            Thread.currentThread().interrupt();
        } catch (IOException e) {
            log.error("写入文件字节失败", e);
            throw new RuntimeException("文件数据读取失败: " + e.getMessage(), e);
        }
        // 是否真正取到了文件数据（byte[] chunk）；没取到时调用方回退到 session print
        return writtenBytes[0] > 0;
    }

}
