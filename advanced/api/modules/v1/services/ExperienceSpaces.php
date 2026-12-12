<?php

namespace api\modules\v1\services;

use api\modules\v1\models\Property;
use api\modules\v1\models\Snapshot;
use api\modules\v1\models\Verse;
use api\modules\v1\models\VerseProperty;
use Yii;
use yii\db\Expression;
use yii\db\Query;
use yii\web\ConflictHttpException;
use yii\web\GoneHttpException;
use yii\web\NotFoundHttpException;
use yii\web\UnauthorizedHttpException;
use yii\web\UnprocessableEntityHttpException;

final class ExperienceSpaces
{
    private const TABLE = '{{%experience_space}}';
    private const VERSIONS = '{{%experience_space_version}}';

    public function __construct(private int $userId)
    {
    }

    public function listing(int $page, int $pageSize): array
    {
        $query = $this->ownedSpaces()
            ->orderBy(['s.updated_at' => SORT_DESC, 's.id' => SORT_DESC]);
        $result = $this->paginate($query, $page, $pageSize);
        $result['items'] = array_map(self::summary(...), $result['items']);
        return $result;
    }

    private static function summary(array $row): array
    {
        return [
            'id' => (int) $row['id'],
            'name' => $row['name'],
            'pointCount' => (int) $row['point_count'],
            'updatedAt' => self::timestamp((int) $row['updated_at']),
            'revision' => (int) $row['revision'],
            'publishedVersion' => $row['published_version'] === null ? null : (int) $row['published_version'],
            'publishedRevision' => $row['publishedRevision'] === null ? null : (int) $row['publishedRevision'],
            'hasCredential' => (bool) $row['hasCredential'],
        ];
    }

    public function publishedScenes(int $page, int $pageSize, string $search): array
    {
        $query = $this->availablePublishedScenes()
            ->select(['verse.id', 'verse.name'])
            ->orderBy(['verse.id' => SORT_DESC]);
        if ($search !== '') {
            $matchName = ['like', 'verse.name', $search];
            $id = filter_var($search, FILTER_VALIDATE_INT, ['options' => ['min_range' => 1, 'max_range' => 2147483647]]);
            if ($id === false) {
                $query->andWhere($matchName);
            } else {
                $query->andWhere(['or', ['verse.id' => $id], $matchName])
                    ->orderBy(new Expression('CASE WHEN verse.id = :sceneId THEN 0 ELSE 1 END, verse.id DESC', [':sceneId' => $id]));
            }
        }
        $result = $this->paginate($query, $page, $pageSize);
        $result['items'] = array_map(
            static fn (array $row): array => ['id' => (int) $row['id'], 'name' => $row['name']],
            $result['items'],
        );
        return $result;
    }

    public function view(int $id): array
    {
        $row = $this->draft($id);
        return self::summary($row) + ['points' => $row['points'], 'slamMaps' => $row['slamMaps']];
    }

    private function draft(int $id): array
    {
        $row = $this->ownedSpaces()->addSelect(['s.points', 's.slam_maps'])->andWhere(['s.id' => $id])->one();
        if (!$row) {
            throw new NotFoundHttpException('空间不存在。');
        }
        $row['points'] = json_decode($row['points'], true, 512, JSON_THROW_ON_ERROR);
        // Earlier MySQL drafts could be stored as JSON strings inside the native JSON column.
        if (is_string($row['points'])) {
            $row['points'] = json_decode($row['points'], true, 512, JSON_THROW_ON_ERROR);
        }
        $calibration = json_decode($row['slam_maps'] ?? '{}', true, 512, JSON_THROW_ON_ERROR);
        $row['slamMaps'] = $calibration['maps'] ?? [];
        $row['assetHashes'] = $calibration['assetHashes'] ?? [];
        return $row;
    }

    public function save(?int $id, array $input): array
    {
        $db = Yii::$app->db;
        return $db->transaction(function () use ($db, $id, $input) {
            $previous = [];
            if ($id !== null) {
                $this->lockSpace($id);
                $draft = $this->draft($id);
                // Preserve the offline-only client's PUT contract without dropping calibration data.
                if (array_key_exists('revision', $input) || array_key_exists('slamMaps', $input) || $draft['slamMaps']) {
                    self::checkRevision($draft, $input['revision'] ?? null);
                }
                $previous = $draft['assetHashes'];
                $input['slamMaps'] ??= $draft['slamMaps'];
            }
            $config = ExperienceSpaceConfig::normalize($input);
            $this->resolvePublishedScenes($config['points']);
            $maps = $config['slamMaps'];
            ExperienceSpaceMaps::referenced($maps, $config['points'], false);
            $hashes = ExperienceSpaceMaps::assetHashes($this->userId, $maps, $previous);
            $row = [
                'name' => $config['name'],
                'points' => self::jsonValue($config['points'], 'points'),
                'slam_maps' => self::jsonValue(['maps' => $maps, 'assetHashes' => $hashes], 'maps'),
                'point_count' => count($config['points']),
                'updated_at' => time(),
            ];
            if ($id === null) {
                $db->createCommand()->insert(self::TABLE, $row + ['user_id' => $this->userId])->execute();
                $id = (int) $db->getLastInsertID();
            } else {
                $row['revision'] = new Expression('[[revision]] + 1');
                $db->createCommand()->update(self::TABLE, $row, ['id' => $id, 'user_id' => $this->userId])->execute();
            }
            return $this->view($id);
        });
    }

    public function manifest(int $id): array
    {
        $draft = $this->draft($id);
        $manifest = $this->buildManifest($draft);
        $maps = ExperienceSpaceMaps::referenced($draft['slamMaps'], $manifest['points'], false);
        ExperienceSpaceMaps::assetHashes($this->userId, $maps, $draft['assetHashes']);
        return $manifest;
    }

    private function buildManifest(array $draft): array
    {
        $config = ExperienceSpaceConfig::normalize($draft);
        $programmes = $this->resolvePublishedScenes($config['points']);
        return [
            'schemaVersion' => ExperienceSpaceConfig::VERSION,
            'spaceId' => (int) $draft['id'],
            'name' => $config['name'],
            'maxActiveScenes' => 1,
            'points' => array_map(
                static fn (array $point): array => $point + ['programmeId' => (int) $programmes[$point['verseId']]],
                $config['points']
            ),
        ];
    }

    public function publish(int $id, mixed $revision): array
    {
        return Yii::$app->db->transaction(function () use ($id, $revision) {
            $this->lockSpace($id);
            $draft = $this->draft($id);
            self::checkRevision($draft, $revision);
            $manifest = $this->buildManifest($draft);
            $maps = ExperienceSpaceMaps::referenced($draft['slamMaps'], $manifest['points'], true);
            $hashes = ExperienceSpaceMaps::assetHashes($this->userId, $maps, $draft['assetHashes']);
            $manifest['slamMaps'] = $maps;
            return $this->activate($id, $revision, $manifest, $hashes);
        });
    }

    public function rollback(int $id, mixed $version): array
    {
        return Yii::$app->db->transaction(function () use ($id, $version) {
            $this->lockSpace($id);
            if (!is_int($version) || $version < 1) {
                throw new UnprocessableEntityHttpException('请选择要恢复的发布版本。');
            }
            $record = (new Query())->from(self::VERSIONS)->where(['space_id' => $id, 'version' => $version])->one();
            if (!$record) {
                throw new NotFoundHttpException('空间版本不存在。');
            }
            [$manifest, $hashes] = $this->validatePublished($record);
            // Reissue the prior configuration under a strictly newer version for cached devices.
            return $this->activate($id, (int) $record['revision'], $manifest, $hashes);
        });
    }

    private function activate(int $id, int $revision, array $manifest, array $hashes): array
    {
        $db = Yii::$app->db;
        $last = (new Query())->from(self::VERSIONS)->where(['space_id' => $id])->max('version');
        $manifest['version'] = (int) $last + 1;
        $db->createCommand()->insert(self::VERSIONS, [
            'space_id' => $id,
            'version' => $manifest['version'],
            'revision' => $revision,
            'name' => $manifest['name'],
            'point_count' => count($manifest['points']),
            'manifest' => self::jsonValue($manifest, 'manifest'),
            'asset_hashes' => self::jsonValue($hashes, 'hashes'),
            'published_at' => time(),
        ])->execute();
        $this->setMetadata($id, ['published_version' => $manifest['version']]);
        return $this->view($id);
    }

    public function versions(int $id, int $page, int $pageSize): array
    {
        if (!$this->ownedSpaces()->andWhere(['s.id' => $id])->exists()) {
            throw new NotFoundHttpException('空间不存在。');
        }
        $query = (new Query())->from(self::VERSIONS)->where(['space_id' => $id])
            ->select(['version', 'revision', 'name', 'point_count', 'published_at'])
            ->orderBy(['version' => SORT_DESC]);
        $result = $this->paginate($query, $page, $pageSize);
        $result['items'] = array_map(static fn (array $row) => [
            'version' => (int) $row['version'],
            'revision' => (int) $row['revision'],
            'name' => $row['name'],
            'pointCount' => (int) $row['point_count'],
            'publishedAt' => self::timestamp((int) $row['published_at']),
        ], $result['items']);
        return $result;
    }

    public function unpublish(int $id): array
    {
        return Yii::$app->db->transaction(function () use ($id) {
            $this->lockSpace($id);
            $this->setMetadata($id, ['published_version' => null]);
            return $this->view($id);
        });
    }

    public function rotateCredential(int $id): string
    {
        $token = bin2hex(random_bytes(32));
        $this->setMetadata($id, ['device_token_hash' => hash('sha256', $token)]);
        return $token;
    }

    public function revokeCredential(int $id): void
    {
        $this->setMetadata($id, ['device_token_hash' => null]);
    }

    public function delete(int $id): void
    {
        Yii::$app->db->transaction(function () use ($id) {
            $this->lockSpace($id);
            if ($this->draft($id)['published_version'] !== null) {
                throw new ConflictHttpException('请先取消发布，再删除空间。');
            }
            Yii::$app->db->createCommand()->delete(self::TABLE, ['id' => $id, 'user_id' => $this->userId])->execute();
        });
    }

    public static function runtime(int $id, string $token): array
    {
        if (!preg_match('/\A[a-f0-9]{64}\z/', $token)) {
            throw new UnauthorizedHttpException('需要有效的空间读取凭据。');
        }
        $row = (new Query())->from(['s' => self::TABLE])
            ->leftJoin(['v' => self::VERSIONS], 'v.space_id = s.id AND v.version = s.published_version')
            ->select(['s.user_id', 's.device_token_hash', 'v.manifest', 'v.asset_hashes'])
            ->where(['s.id' => $id])->one();
        if (!$row || !hash_equals((string) $row['device_token_hash'], hash('sha256', $token))) {
            throw new UnauthorizedHttpException('需要有效的空间读取凭据。');
        }
        if ($row['manifest'] === null) {
            throw new GoneHttpException('空间尚未发布或已下架。');
        }
        $owner = new self((int) $row['user_id']);
        [$manifest] = $owner->validatePublished($row);
        return $manifest;
    }

    private function validatePublished(array $row): array
    {
        $manifest = json_decode($row['manifest'], true, 512, JSON_THROW_ON_ERROR);
        $hashes = json_decode($row['asset_hashes'], true, 512, JSON_THROW_ON_ERROR);
        $programmes = $this->resolvePublishedScenes($manifest['points']);
        foreach ($manifest['points'] as $point) {
            if ($point['programmeId'] !== (int) $programmes[$point['verseId']]) {
                throw new UnprocessableEntityHttpException('场景发布编号已变更，请重新发布空间。');
            }
        }
        $maps = ExperienceSpaceMaps::referenced($manifest['slamMaps'], $manifest['points'], true);
        ExperienceSpaceMaps::assetHashes($this->userId, $maps, $hashes);
        return [$manifest, $hashes];
    }

    private function setMetadata(int $id, array $values): void
    {
        $rows = Yii::$app->db->createCommand()->update(self::TABLE, $values, ['id' => $id, 'user_id' => $this->userId])->execute();
        if (!$rows && !$this->ownedSpaces()->andWhere(['s.id' => $id])->exists()) {
            throw new NotFoundHttpException('空间不存在。');
        }
    }

    private static function checkRevision(array $draft, mixed $revision): void
    {
        if ($revision !== (int) $draft['revision']) {
            throw new ConflictHttpException('草稿已更新，请重新打开空间后重试。');
        }
    }

    private function lockSpace(int $id): void
    {
        $db = Yii::$app->db;
        $lock = $db->driverName === 'mysql' ? ' FOR UPDATE' : '';
        $found = $db->createCommand(
            'SELECT [[id]] FROM ' . self::TABLE . ' WHERE [[id]] = :id AND [[user_id]] = :owner' . $lock,
            [':id' => $id, ':owner' => $this->userId]
        )->queryScalar();
        if ($found === false) {
            throw new NotFoundHttpException('空间不存在。');
        }
    }

    private static function jsonValue(array $value, string $name): Expression
    {
        // Bind JSON once on both MySQL native JSON and SQLite text storage.
        $json = json_encode($value, JSON_THROW_ON_ERROR | JSON_UNESCAPED_UNICODE | JSON_PRESERVE_ZERO_FRACTION);
        return new Expression(':' . $name, [':' . $name => $json]);
    }

    private function resolvePublishedScenes(array $points): array
    {
        $ids = array_column($points, 'verseId');
        $rows = $this->availablePublishedScenes()
            ->select(['verse.id', 'published.programmeId'])
            ->andWhere(['verse.id' => array_values(array_unique($ids))])
            ->all();
        $programmes = array_column($rows, 'programmeId', 'id');
        foreach ($points as $point) {
            if (!isset($programmes[$point['verseId']])) {
                throw new UnprocessableEntityHttpException('点位「' . $point['name'] . '」引用了未发布或不可访问的场景。');
            }
        }
        return $programmes;
    }

    private function availablePublishedScenes(): Query
    {
        // Use the same verse ID, publication pointer and visibility rules as the scene APIs.
        $published = (new Query())->select(['verse_id', 'programmeId' => 'MIN(id)'])
            ->from(Snapshot::tableName())
            ->groupBy('verse_id');
        $public = (new Query())->select('vp.verse_id')
            ->from(['vp' => VerseProperty::tableName()])
            ->innerJoin(['property' => Property::tableName()], 'property.id = vp.property_id')
            ->where(['property.key' => 'public'])
            ->andWhere('vp.verse_id = verse.id');
        $collaborative = (new Query())->select('gv.verse_id')
            ->from(['gv' => '{{%group_verse}}'])
            ->innerJoin(['gu' => '{{%group_user}}'], 'gu.group_id = gv.group_id')
            ->where(['gu.user_id' => $this->userId])
            ->andWhere('gv.verse_id = verse.id');
        $visible = [
            'or',
            ['verse.author_id' => $this->userId],
            ['exists', $public],
            ['exists', $collaborative],
        ];
        $roles = Yii::$app->authManager->getRolesByUser($this->userId);
        if (isset($roles['manager']) || isset($roles['admin'])) {
            $organizationScenes = Verse::find()->select('verse.id');
            OrganizationSceneAccess::applyScope($organizationScenes, $this->userId);
            $visible[] = ['in', 'verse.id', $organizationScenes];
        }

        return (new Query())->from(['verse' => Verse::tableName()])
            ->innerJoin(['published' => $published], 'published.verse_id = verse.id')
            ->where($visible);
    }

    private function ownedSpaces(): Query
    {
        return (new Query())->from(['s' => self::TABLE])
            ->leftJoin(['v' => self::VERSIONS], 'v.space_id = s.id AND v.version = s.published_version')
            ->select([
                's.id', 's.name', 's.point_count', 's.updated_at', 's.revision', 's.published_version',
                'publishedRevision' => 'v.revision',
                'hasCredential' => new Expression('s.device_token_hash IS NOT NULL'),
            ])
            ->where(['s.user_id' => $this->userId]);
    }

    private function paginate(Query $query, int $page, int $pageSize): array
    {
        return [
            'total' => (int) $query->count(),
            'items' => $query->limit($pageSize)->offset(($page - 1) * $pageSize)->all(),
        ];
    }

    private static function timestamp(int $value): string
    {
        return gmdate('Y-m-d\TH:i:s\Z', $value);
    }
}
