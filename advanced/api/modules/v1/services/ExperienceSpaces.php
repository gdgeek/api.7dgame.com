<?php

namespace api\modules\v1\services;

use api\modules\v1\models\Property;
use api\modules\v1\models\Snapshot;
use api\modules\v1\models\Verse;
use api\modules\v1\models\VerseProperty;
use Yii;
use yii\db\Expression;
use yii\db\Query;
use yii\web\NotFoundHttpException;
use yii\web\UnprocessableEntityHttpException;

final class ExperienceSpaces
{
    private const TABLE = '{{%experience_space}}';

    public function __construct(private int $userId)
    {
    }

    public function listing(int $page, int $pageSize): array
    {
        $query = $this->ownedSpaces()
            ->select(['id', 'name', 'point_count', 'updated_at'])
            ->orderBy(['updated_at' => SORT_DESC, 'id' => SORT_DESC]);
        $result = $this->paginate($query, $page, $pageSize);
        $result['items'] = array_map(
            static fn (array $row): array => [
                'id' => (int) $row['id'],
                'name' => $row['name'],
                'pointCount' => (int) $row['point_count'],
                'updatedAt' => self::timestamp((int) $row['updated_at']),
            ],
            $result['items'],
        );
        return $result;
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
        $row = $this->ownedSpaces()->andWhere(['id' => $id])->one();
        if ($row === false) {
            throw new NotFoundHttpException('空间不存在。');
        }
        return [
            'id' => (int) $row['id'],
            'name' => $row['name'],
            'points' => json_decode($row['points'], true, 512, JSON_THROW_ON_ERROR),
            'updatedAt' => self::timestamp((int) $row['updated_at']),
        ];
    }

    public function save(?int $id, array $input): array
    {
        if ($id !== null && !$this->ownedSpaces()->andWhere(['id' => $id])->exists()) {
            throw new NotFoundHttpException('空间不存在。');
        }
        $config = ExperienceSpaceConfig::normalize($input);
        $this->resolvePublishedScenes($config['points']);

        $db = Yii::$app->db;
        $updatedAt = time();
        $row = [
            'name' => $config['name'],
            'points' => json_encode($config['points'], JSON_THROW_ON_ERROR | JSON_UNESCAPED_UNICODE | JSON_PRESERVE_ZERO_FRACTION),
            'point_count' => count($config['points']),
            'updated_at' => $updatedAt,
        ];
        if ($id === null) {
            $db->createCommand()->insert(self::TABLE, $row + ['user_id' => $this->userId])->execute();
            $id = (int) $db->getLastInsertID();
        } else {
            $db->createCommand()->update(self::TABLE, $row, ['id' => $id, 'user_id' => $this->userId])->execute();
        }
        return ['id' => $id] + $config + ['updatedAt' => self::timestamp($updatedAt)];
    }

    public function manifest(int $id): array
    {
        $config = ExperienceSpaceConfig::normalize($this->view($id));
        $programmeIds = $this->resolvePublishedScenes($config['points']);
        $points = array_map(
            static fn (array $point): array => $point + ['programmeId' => (int) $programmeIds[$point['verseId']]],
            $config['points'],
        );
        return [
            'schemaVersion' => ExperienceSpaceConfig::VERSION,
            'spaceId' => $id,
            'name' => $config['name'],
            'maxActiveScenes' => 1,
            'points' => $points,
        ];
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
        return (new Query())->from(self::TABLE)->where(['user_id' => $this->userId]);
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
