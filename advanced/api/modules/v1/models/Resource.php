<?php

namespace api\modules\v1\models;

use api\modules\v1\models\User;
use Yii;
use yii\behaviors\BlameableBehavior;
use OpenApi\Annotations as OA;

use yii\caching\TagDependency;

/**
 * This is the model class for table "resource".
 *
 * @OA\Schema(
 *     schema="Resource",
 *     title="资源",
 *     description="资源模型",
 *     @OA\Property(property="id", type="integer", description="资源ID", example=1),
 *     @OA\Property(property="name", type="string", description="资源名称", example="My Resource"),
 *     @OA\Property(property="type", type="string", description="资源类型", example="image"),
 *     @OA\Property(property="uuid", type="string", description="资源UUID", example="550e8400-e29b-41d4-a716-446655440000"),
 *     @OA\Property(property="info", type="string", description="资源信息（JSON）", example="{}"),
 *     @OA\Property(property="hasSubtitle", type="boolean", description="音视频素材是否已绑定有效字幕"),
 *     @OA\Property(property="image_id", type="integer", description="预览图片ID", example=10),
 *     @OA\Property(property="created_at", type="string", format="date-time", description="创建时间"),
 *     @OA\Property(property="file", ref="#/components/schemas/File", description="文件对象"),
 *     @OA\Property(property="image", ref="#/components/schemas/File", description="预览图片对象")
 * )
 *
 * @property int $id
 * @property string $name
 * @property string $type
 * @property int $author_id
 * @property string $created_at
 * @property int $file_id
 * @property int|null $image_id
 * @property string|null $info
 * @property int|null $updater_id
 * @property string|null $uuid
 *
 * @property User $author
 * @property File $file
 * @property File $image
 * @property User $updater
 */
class Resource extends \yii\db\ActiveRecord

{
    public const DEFAULT_POLYGEN_INFO = '{"size":{"x":1,"y":1,"z":1},"center":{"x":0,"y":0,"z":0},"anim":[],"faces":0}';
    private const INITIALIZED_TYPES = ['picture', 'video', 'audio', 'polygen', 'voxel'];

    public ?bool $hasSubtitle = null;


    public function  afterSave($insert, $changedAttributes)
    {
        if (!$insert && \api\modules\v1\services\SubtitleResources::enabled() && $this->leavesMediaType($changedAttributes['type'] ?? null)) {
            static::getDb()->createCommand()->delete('{{%resource_subtitle}}', ['media_resource_id' => $this->id])->execute();
        }
        parent::afterSave($insert, $changedAttributes);
        TagDependency::invalidate(Yii::$app->cache, 'resource_cache');
    }

    private function leavesMediaType(?string $oldType): bool
    {
        return in_array($oldType, ['audio', 'video'], true) && !in_array($this->type, ['audio', 'video'], true);
    }

    public function transactions()
    {
        return $this->leavesMediaType($this->getOldAttribute('type'))
            ? [$this->scenario => self::OP_UPDATE] : parent::transactions();
    }

    public function behaviors()
    {
        return [
            [
                'class' => BlameableBehavior::class,
                'createdByAttribute' => 'author_id',
                'updatedByAttribute' => 'updater_id',
            ],
        ];
    }
    /**
     * {@inheritdoc}
     */
    public static function tableName()
    {
        return 'resource';
    }

    /**
     * {@inheritdoc}
     */
    public function rules()
    {
        return [
            [['name', 'type', 'file_id'], 'required'],
            [['author_id', 'updater_id', 'file_id', 'image_id'], 'integer'],
            [['created_at'], 'safe'],
            ['info', 'validateInitializationInfo', 'skipOnEmpty' => false],
            [['name', 'type', 'uuid'], 'string', 'max' => 255],
            [['uuid'], 'unique'],
            [['updater_id'], 'exist', 'skipOnError' => true, 'targetClass' => User::class, 'targetAttribute' => ['updater_id' => 'id']],
            [['author_id'], 'exist', 'skipOnError' => true, 'targetClass' => User::class, 'targetAttribute' => ['author_id' => 'id']],
            [['file_id'], 'exist', 'skipOnError' => true, 'targetClass' => File::class, 'targetAttribute' => ['file_id' => 'id']],
            [['image_id'], 'exist', 'skipOnError' => true, 'targetClass' => File::class, 'targetAttribute' => ['image_id' => 'id']],
        ];
    }

    public function validateInitializationInfo(string $attribute): void
    {
        $type = (string) $this->type;
        if (!in_array(strtolower(trim($type)), self::INITIALIZED_TYPES, true)) {
            return;
        }

        $fileOrTypeChanged = $this->isAttributeChanged('file_id', false) || $this->isAttributeChanged('type');
        $infoChanged = array_key_exists($attribute, $this->getDirtyAttributes([$attribute]));
        if (!$this->isNewRecord && !$fileOrTypeChanged && !$infoChanged) {
            return;
        }
        if (!$this->isNewRecord && $fileOrTypeChanged && !$infoChanged) {
            $this->addError($attribute, 'Initialize the new file or resource type and provide its info.');
            return;
        }
        $info = $this->$attribute;
        $issue = self::initializationIssue($type, $info);
        if ($issue !== null) {
            $this->addError($attribute, $issue);
        } elseif (is_array($info) || is_object($info)) {
            $encoded = json_encode($info);
            if ($encoded === false) {
                $this->addError($attribute, 'Provide valid JSON for the resource info.');
                return;
            }
            $this->$attribute = $encoded;
        }
    }

    public static function initializationIssue(string $type, mixed $info): ?string
    {
        return self::initializationProblem($type, $info)['message'] ?? null;
    }

    /** @return array{reason: string, message: string}|null */
    public static function initializationProblem(string $type, mixed $info): ?array
    {
        $type = strtolower(trim($type));
        if (!in_array($type, self::INITIALIZED_TYPES, true)) {
            return null;
        }
        $info = is_string($info) ? json_decode($info) : $info;
        $metadata = (array) $info;
        if ((!is_array($info) && !is_object($info)) || $metadata === []) {
            return ['reason' => 'info', 'message' => 'Initialize this resource and provide its info.'];
        }

        $size = (array) ($metadata['size'] ?? []);
        if (in_array($type, ['picture', 'video'], true)
            && (!self::isPixelSize($size['x'] ?? null) || !self::isPixelSize($size['y'] ?? null))) {
            return ['reason' => 'size', 'message' => 'Provide the actual pixel width and height in info.size.'];
        }
        if (in_array($type, ['audio', 'video'], true)) {
            $length = $metadata['length'] ?? null;
            if (!self::isFiniteNumber($length) || $length <= 0) {
                return ['reason' => 'duration', 'message' => 'Provide the media duration in seconds in info.length.'];
            }
        }
        if (in_array($type, ['polygen', 'voxel'], true)) {
            $center = (array) ($metadata['center'] ?? []);
            foreach (['x', 'y', 'z'] as $axis) {
                if (!self::isFiniteNumber($size[$axis] ?? null) || $size[$axis] < 0
                    || !self::isFiniteNumber($center[$axis] ?? null)) {
                    return ['reason' => 'bounds', 'message' => 'Provide the measured model bounds and center in info.size and info.center.'];
                }
            }
            $placeholder = $type === 'polygen' && min($size['x'], $size['y'], $size['z']) == 1
                && max($size['x'], $size['y'], $size['z']) == 1
                && $center['x'] == 0 && $center['y'] == 0 && $center['z'] == 0
                && in_array($metadata['faces'] ?? null, [0, 0.0], true) && ($metadata['anim'] ?? null) === [];
            if (max($size['x'], $size['y'], $size['z']) <= 0 || $placeholder) {
                return ['reason' => 'bounds', 'message' => 'Process the model and provide the measured bounds instead of placeholder info.'];
            }
        }
        return null;
    }

    public static function initializationIssues(array $ids): array
    {
        if ($ids === []) {
            return [];
        }
        $resources = self::find()->select(['id', 'type', 'info'])->where(['id' => $ids])->asArray()->indexBy('id')->all();
        $infoColumn = self::getTableSchema()->getColumn('info');
        $issues = [];
        foreach ($ids as $id) {
            $resource = $resources[$id] ?? null;
            $issue = $resource === null
                ? 'Select an existing resource.'
                : self::initializationIssue((string) $resource['type'], $infoColumn->phpTypecast($resource['info']));
            if ($issue !== null) {
                $issues[$id] = $issue;
            }
        }
        return $issues;
    }

    private static function isFiniteNumber(mixed $value): bool
    {
        return (is_int($value) || is_float($value)) && is_finite($value);
    }

    private static function isPixelSize(mixed $value): bool
    {
        return self::isFiniteNumber($value) && $value > 0 && $value <= 2147483647 && floor($value) === (float) $value;
    }

    /**
     * {@inheritdoc}
     */
    public function attributeLabels()
    {
        return [
            'id' => 'ID',
            'name' => 'Name',
            'type' => 'Type',
            'author_id' => 'Author ID',
            'updater_id' => 'Updater ID',
            'created_at' => 'Created At',
            'file_id' => 'File ID',
            'image_id' => 'Image ID',
            'info' => 'Info',
            'uuid' => 'Uuid',
        ];
    }

    /**
     * Gets query for [[Author]].
     *
     * @return \yii\db\ActiveQuery|UserQuery
     */
    public function getAuthor()
    {
        return $this->hasOne(User::class, ['id' => 'author_id']);
    }
    /**
     * Gets query for [[Author]].
     *
     * @return \yii\db\ActiveQuery|UserQuery
     */
    public function getUpdater()
    {
        return $this->hasOne(User::class, ['id' => 'updater_id']);
    }
    /**
     * Gets query for [[File]].
     *
     * @return \yii\db\ActiveQuery|yii\db\ActiveQuery
     */
    public function getFile()
    {
        return $this->hasOne(File::class, ['id' => 'file_id']);
    }

    /**
     * Gets query for [[Image]].
     *
     * @return \yii\db\ActiveQuery|yii\db\ActiveQuery
     */
    public function getImage()
    {
        return $this->hasOne(File::class, ['id' => 'image_id']);
    }

    /**
     * {@inheritdoc}
     * @return ResourceQuery the active query used by this AR class.
     */
    public static function find()
    {
        return new ResourceQuery(get_called_class());
    }
    public function afterFind()
    {

        parent::afterFind();
        if (empty($this->uuid)) {
            $this->uuid = \common\components\UuidHelper::uuid();
            $this->save();
        }
    }
    public function afterDelete()
    {
        parent::afterDelete();
        foreach (array_unique(array_filter([$this->file_id, $this->image_id])) as $fileId) {
            if (!self::find()->where(['or', ['file_id' => $fileId], ['image_id' => $fileId]])->exists()) {
                File::findOne($fileId)?->delete();
            }
        }
    }

  

    public function extraFields()
    {
        return [
            'file',
            'image',
            'author',
        ];
    }
    /*
    public function getSample()
    {
    return ['id' => $this->id, 'info' => $this->info, 'md5' => $this->file->md5, 'uuid' => $this->uuid, 'fileData' => $this->file, 'file' => $this->file->url, 'type' => $this->type];
    }*/
    public function fields()
    {
        $fields = [
            'id',
            'info'=>function($model){
                if($model->type === 'polygen' && self::isEmptyInfo($model->info)){
                    return self::DEFAULT_POLYGEN_INFO;
                }
                if(!is_string($model->info) && !is_null($model->info)){
                    return json_encode($model->info);
                }
                return $model->info;
            },
            'name',
            'uuid',
            'type',
            'image_id',
            'image' => function ($model) {
                return $this->image;
            },
            'created_at', 'file' => function ($model) {
                return $this->file;
            },

        ];
        if ($this->hasSubtitle !== null) {
            $fields[] = 'hasSubtitle';
        }
        return $fields;
    }

    private static function isEmptyInfo($info): bool
    {
        if ($info === null || $info === '') {
            return true;
        }

        if (is_array($info)) {
            return count($info) === 0;
        }

        if (is_object($info)) {
            return count(get_object_vars($info)) === 0;
        }

        return false;
    }

}
