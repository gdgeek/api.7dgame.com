<?php

use yii\db\Migration;

class m261212_031100_create_experience_space extends Migration
{
    private const TABLE = '{{%experience_space}}';
    private const ROUTE_PREFIX = '@restful/v1/experience-space/';
    private const ACTIONS = ['index', 'view', 'create', 'update', 'published-scenes', 'manifest'];

    public function safeUp()
    {
        $options = $this->db->driverName === 'mysql'
            ? 'CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci ENGINE=InnoDB'
            : null;
        $this->createTable(self::TABLE, [
            'id' => $this->primaryKey(),
            'user_id' => $this->integer()->notNull(),
            'name' => $this->string(120)->notNull(),
            'points' => $this->json()->notNull(),
            'point_count' => $this->smallInteger()->notNull(),
            'updated_at' => $this->integer()->notNull(),
            'CONSTRAINT [[fk_experience_space_owner]] FOREIGN KEY ([[user_id]]) REFERENCES {{%user}} ([[id]]) ON DELETE CASCADE',
        ], $options);
        $this->createIndex('idx-experience_space-owner-updated', self::TABLE, ['user_id', 'updated_at', 'id']);

        $now = time();
        foreach (self::ACTIONS as $action) {
            $permission = self::ROUTE_PREFIX . $action;
            $this->upsert('{{%auth_item}}', [
                'name' => $permission,
                'type' => 2,
                'description' => $permission,
                'created_at' => $now,
                'updated_at' => $now,
            ], false);
            $this->upsert('{{%auth_item_child}}', ['parent' => '基础操作', 'child' => $permission], false);
        }
    }

    public function safeDown()
    {
        foreach (self::ACTIONS as $action) {
            $permission = self::ROUTE_PREFIX . $action;
            $this->delete('{{%auth_item_child}}', ['child' => $permission]);
            $this->delete('{{%auth_item}}', ['name' => $permission]);
        }

        $this->dropTable(self::TABLE);
    }
}
