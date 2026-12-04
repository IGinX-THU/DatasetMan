package com.tsinghua.service;

import cn.edu.tsinghua.iginx.session.ClusterInfo;
import cn.edu.tsinghua.iginx.session.Column;
import cn.edu.tsinghua.iginx.session.Session;
import cn.edu.tsinghua.iginx.thrift.RemovedStorageEngineInfo;
import cn.edu.tsinghua.iginx.thrift.StorageEngineInfo;
import cn.edu.tsinghua.iginx.thrift.StorageEngineType;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.tsinghua.auth.service.DataPermissionService;
import com.tsinghua.auth.util.AuthUtil;
import com.tsinghua.dto.ColumnDto;
import com.tsinghua.dto.StorageEngineInfoDto;
import com.tsinghua.dto.request.BaseStorageEngineRequest;
import com.tsinghua.entity.DataArchiveEntity;
import com.tsinghua.entity.DatasetVersionEntity;
import com.tsinghua.enums.SchemaPrefix;
import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.context.annotation.Lazy;
import org.springframework.stereotype.Service;
import org.springframework.util.CollectionUtils;
import org.springframework.util.StringUtils;

import java.util.*;
import java.util.stream.Collectors;


/**
 * 数据源管理服务
 */
@Slf4j
@Service
public class DataSourceService {

    @Autowired
    private Session iginxSession;

    @Autowired
    private DataPermissionService dataPermissionService;

    @Autowired
    private DataArchiveService dataArchiveService;

    @Autowired
    @Lazy
    private DatasetVersionService datasetVersionService;

    /**
     * 注册异构数据源
     */
    public boolean registerDataSource(BaseStorageEngineRequest request) throws Exception {

        String tablePrefix = StringUtils.hasText(request.getDataPrefix()) ?
                request.getSchemaPrefix() + "." + request.getDataPrefix() :
                request.getSchemaPrefix();

        if (dataPermissionService.existTablePrefix(tablePrefix)) {
            throw new IllegalArgumentException("数据资源已存在");
        }
        // iginxSession.openSession();
        iginxSession.addStorageEngine(request.getIp(),
                request.getPort(),
                StorageEngineType.findByValue(request.getStorageEngineType()),
                request.buildExtraParams());
        // iginxSession.closeSession();
        dataPermissionService.saveTablePrefix(tablePrefix);
        log.info("成功注册数据源: {}", request);

        // 保存数据源档案（系统内部注册的作业输出目录也保存，由查询接口过滤）
        saveDataSourceArchive(request, tablePrefix);

        return true;
    }

    /**
     * 移除异构数据源
     */
    public boolean removeDataSource(StorageEngineInfoDto storageEngineInfoDto) throws Exception {

        // 删除对应的数据档案元数据
        String tablePrefix = StringUtils.hasText(storageEngineInfoDto.getDataPrefix()) ?
                storageEngineInfoDto.getSchemaPrefix() + "." + storageEngineInfoDto.getDataPrefix() :
                storageEngineInfoDto.getSchemaPrefix();
        try {
            // 同名档案可能存在多条历史遗留记录，全部删除
            List<DataArchiveEntity> archives = dataArchiveService.findAllByName(tablePrefix);
            int deleted = 0;
            for (DataArchiveEntity archive : archives) {
                // 主键优先取id（读取回档时可能未映射），回退到createTime列（写入时与主键同值）
                Long archiveKey = archive.getId() != null ? archive.getId() : archive.getCreateTime();
                if (archiveKey != null) {
                    dataArchiveService.deleteArchive(archiveKey);
                    deleted++;
                } else {
                    log.warn("数据源档案 {} 有一条记录缺少主键时间戳，跳过删除，请手工处理", tablePrefix);
                }
            }
            if (deleted > 0) {
                log.info("已删除数据源档案元数据 {} 条: {}", deleted, tablePrefix);
            }
        } catch (Exception e) {
            log.error("删除数据源档案元数据失败", e);
        }

        // iginxSession.openSession();
        RemovedStorageEngineInfo removedStorageEngineInfo = new RemovedStorageEngineInfo(storageEngineInfoDto.getIp(), storageEngineInfoDto.getPort(), storageEngineInfoDto.getSchemaPrefix(), storageEngineInfoDto.getDataPrefix());
        List<RemovedStorageEngineInfo> removedStorageEngineList = Collections.singletonList(removedStorageEngineInfo);
        iginxSession.removeStorageEngine(removedStorageEngineList, true);
        // iginxSession.closeSession();

        dataPermissionService.deleteByTablePrefix(tablePrefix);

        return true;
    }

    public List<StorageEngineInfoDto> dataSourceList() throws Exception {
        // iginxSession.openSession();
        ClusterInfo clusterInfo = iginxSession.getClusterInfo();
        List<StorageEngineInfo> storageEngineInfos = clusterInfo.getStorageEngineInfos();
        List<StorageEngineInfoDto> storageEngineInfoDtos = storageEngineInfos.stream().map(s -> new StorageEngineInfoDto(s.id, s.ip, s.port, s.type.getValue(), s.schemaPrefix, s.dataPrefix)).collect(Collectors.toList());

        // 从数据源档案回填数据模态（注册时的数据模态选项保存于档案desc）
        try {
            List<DataArchiveEntity> archives = dataArchiveService.queryArchives(null, "datasource", null, null, null, null);
            Map<String, String> modalityMap = new HashMap<>();
            if (!CollectionUtils.isEmpty(archives)) {
                archives.forEach(archive -> {
                    if (StringUtils.hasText(archive.getName()) && StringUtils.hasText(archive.getDesc())) {
                        modalityMap.putIfAbsent(archive.getName(), archive.getDesc());
                    }
                });
            }
            if (!modalityMap.isEmpty()) {
                storageEngineInfoDtos.forEach(storageEngineInfoDto -> {
                    String tablePrefix = StringUtils.hasText(storageEngineInfoDto.getDataPrefix()) ?
                            storageEngineInfoDto.getSchemaPrefix() + "." + storageEngineInfoDto.getDataPrefix() :
                            storageEngineInfoDto.getSchemaPrefix();
                    storageEngineInfoDto.setDataModality(modalityMap.get(tablePrefix));
                });
            }
        } catch (Exception e) {
            log.warn("回填数据源数据模态失败: {}", e.getMessage());
        }
        // iginxSession.closeSession();
        if (!AuthUtil.isAdmin()) {
            List<StorageEngineInfoDto> filteredList = new ArrayList<>();
            List<String> accessibleTables = dataPermissionService.getCurrentUserAccessibleTables();
            if (CollectionUtils.isEmpty(accessibleTables)) {
                return filteredList;
            }
            accessibleTables.forEach(accessibleTable -> filteredList.addAll(
                    storageEngineInfoDtos.stream().filter(storageEngineInfoDto -> {
                                String tablePrefix = StringUtils.hasText(storageEngineInfoDto.getDataPrefix()) ?
                                        storageEngineInfoDto.getSchemaPrefix() + "." + storageEngineInfoDto.getDataPrefix() :
                                        storageEngineInfoDto.getSchemaPrefix();
                                return accessibleTable.equalsIgnoreCase(tablePrefix) && !"file_system.sys_data".equals(tablePrefix);
                    })
                            .collect(Collectors.toList())));
            return filteredList;
        }
        return storageEngineInfoDtos;
    }

    /**
     * 查询全部已注册数据源档案（type=datasource），供创建数据集弹窗下拉选取。
     */    public List<DataArchiveEntity> dataSourceArchives() {
        List<DataArchiveEntity> archives = dataArchiveService.queryArchives(null, "datasource", null, null, null, null);
        // 排除系统内部注册的作业输出目录（file_system.sys_data 及其子路径）
        String internalPrefix = SchemaPrefix.FILE_SYSTEM + "." + SchemaPrefix.SYS_DIR_PREFIX;
        return archives.stream()
                .filter(a -> a.getName() == null || !a.getName().startsWith(internalPrefix))
                .collect(Collectors.toList());
    }

    /**
     * 更新数据源档案中的数据模态（档案不存在时补建，desc字段与注册时数据模态同源）
     */
    public void updateDataSourceModality(String tablePrefix, String dataModality) throws Exception {
        DataArchiveEntity archive = dataArchiveService.findByName(tablePrefix);
        if (archive == null) {
            archive = new DataArchiveEntity();
            archive.setName(tablePrefix);
            archive.setType("datasource");
            archive.setCreateTime(stableArchiveKey(tablePrefix));
        } else if (archive.getId() == null && archive.getCreateTime() == null) {
            archive.setCreateTime(stableArchiveKey(tablePrefix));
        }
        archive.setDesc(dataModality);
        dataArchiveService.saveArchive(archive);
        log.info("数据源数据模态已更新: {}, dataModality={}", tablePrefix, dataModality);
    }

    public List<ColumnDto> dataSourceTree() throws Exception {
        // 从数据档案获取描述/模态信息
        List<DataArchiveEntity> archives = dataArchiveService.findAll();
        Map<String, String> archiveMap = new HashMap<>();
        if (!CollectionUtils.isEmpty(archives)) {
            archives.forEach(archive -> {
                if (StringUtils.hasText(archive.getName()) && StringUtils.hasText(archive.getDesc())) {
                    archiveMap.putIfAbsent(archive.getName(), archive.getDesc());
                }
            });
        }

        // 从数据集版本获取dataModality（用于datasets.路径）
        List<DatasetVersionEntity> allVersions = datasetVersionService.listAllAccessibleVersions();
        Map<String, String> versionModalityMap = new HashMap<>();
        if (!CollectionUtils.isEmpty(allVersions)) {
            allVersions.forEach(v -> {
                if (StringUtils.hasText(v.getStoragePath()) && StringUtils.hasText(v.getDataModality())) {
                    versionModalityMap.put(v.getStoragePath(), v.getDataModality());
                }
            });
        }

        List<ColumnDto> tree = iginxSession.showColumns().stream()
                .filter(column -> !column.getPath().contains("relational_system"))
                .map(column -> {
                    ColumnDto dto = new ColumnDto();
                    dto.setPath(column.getPath());
                    dto.setDataType(column.getDataType().getValue());
                    
                    // 优先从数据集版本获取dataModality
                    String modality = null;
                    if (!versionModalityMap.isEmpty()) {
                        // 查找匹配的版本（tree路径可能是datasets.xxx.v_yyy.field，需要匹配前缀）
                        modality = versionModalityMap.entrySet().stream()
                                .filter(entry -> column.getPath().startsWith(entry.getKey()))
                                .map(Map.Entry::getValue)
                                .findFirst()
                                .orElse(null);
                    }

                    // 没有数据集的，从数据档案获取dataModality
                    if (modality == null && !archiveMap.isEmpty()) {
                        modality = archiveMap.entrySet().stream()
                                .filter(entry -> column.getPath().startsWith(entry.getKey()))
                                .map(Map.Entry::getValue)
                                .findFirst()
                                .orElse(null);
                    }
                    
                    dto.setDataModality(modality);
                    return dto;
                })
                .collect(Collectors.toList());

        if (!AuthUtil.isAdmin()) {
            List<String> accessibleTables = dataPermissionService.getCurrentUserAccessibleTables();
            if (CollectionUtils.isEmpty(accessibleTables)) {
                return Collections.emptyList();
            }
            Set<String> accessibleSet = new HashSet<>(accessibleTables);
            return tree.stream()
                    .filter(columnDto -> accessibleSet.stream()
                            .anyMatch(prefix -> columnDto.getPath().startsWith(prefix)) || columnDto.getPath().startsWith("transform."))
                    .collect(Collectors.toList());
        }
        return tree;
    }

    /**
     * 保存数据源档案
     */
    private void saveDataSourceArchive(BaseStorageEngineRequest request, String tablePrefix) {
        try {
            // 同名档案已存在则复用（沿用其主键原地覆盖更新），不存在则新建；
            // 新档案的主键由tablePrefix稳定派生，重复注册天然覆盖同一条档案，不会产生同名重复档案
            DataArchiveEntity archive = dataArchiveService.findByName(tablePrefix);
            if (archive == null) {
                archive = new DataArchiveEntity();
                archive.setName(tablePrefix);
                archive.setType("datasource");
                archive.setCreateTime(stableArchiveKey(tablePrefix));
            } else if (archive.getId() == null && archive.getCreateTime() == null) {
                // 旧档案读取时丢失主键，改用稳定主键重建，保证后续注册可覆盖到同一条
                archive.setCreateTime(stableArchiveKey(tablePrefix));
            }
            archive.setDesc(request.getDescription());

            log.info("准备保存数据源档案: name={}, desc={}", archive.getName(), archive.getDesc());

            // 从上下文获取用户名
            archive.setOwner(AuthUtil.getCurrentUsername());

            // 将请求对象转换为JSON字符串保存到config字段
            ObjectMapper objectMapper = new ObjectMapper();
            String configJson = objectMapper.writeValueAsString(request);
            archive.setConfig(configJson);

            dataArchiveService.saveArchive(archive);
            log.info("数据源档案已保存: {}, desc={}", tablePrefix, archive.getDesc());
        } catch (Exception e) {
            log.error("保存数据源档案失败", e);
            // 不抛出异常，避免影响主流程
        }
    }

    /**
     * 由tablePrefix稳定派生的档案主键（FNV-1a 64位，截取62位保证deleteArchive的key+1不溢出）。
     * 同名数据源重复注册/卸载重建时覆盖同一条档案，避免每次生成本次时间戳导致同名重复档案
     */
    private static long stableArchiveKey(String tablePrefix) {
        long hash = 0xcbf29ce484222325L;
        for (byte b : tablePrefix.getBytes(java.nio.charset.StandardCharsets.UTF_8)) {
            hash ^= (b & 0xff);
            hash *= 0x100000001b3L;
        }
        return hash & 0x3fffffffffffffffL;
    }

}
